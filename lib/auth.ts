import { isEmailConfigured, isEmailVerificationRequired, sendPasswordResetEmail, sendVerificationEmail } from "@/lib/email";
import { betterAuth, type BetterAuthOptions, type DBAdapter } from "better-auth";
import { APIError, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { MongoNetworkError, type Db, type MongoClient } from "mongodb";
import mongoose from "mongoose";
import { mongodbAdapter } from "better-auth/adapters/mongodb";
import { isConfigured } from "@/lib/env";
import { deleteAccountData } from "@/lib/account-cleanup";
import connectMongoDB from "@/lib/mongodb";
import { createAuthAttemptLimiter, getAuthSecurityOptions, isValidPassword, PASSWORD_REQUIREMENT_MESSAGE } from "@/lib/auth-security";
import { reportFailure } from "@/lib/error-reporting";
const DUPLICATE_EMAIL_MESSAGE = "An account with this email already exists.";
const RESET_PASSWORD_TOKEN_TTL_SECONDS = 60 * 60;

// Better Auth uses the app's own connection, in the same database, so there is
// one pool rather than two. The connection is made on first use, after this
// file has loaded, so these look it up each time. They are all the parts of the
// driver that Better Auth's adapter calls.
function openCollection(name: string) {
  const { db } = mongoose.connection;
  if (!db) throw new Error("The database is not connected.");
  return db.collection(name);
}

async function connectForIndexes() {
  try {
    await connectMongoDB();
  } catch (cause) {
    // The one kind of failure after which the adapter tries its indexes again.
    throw new MongoNetworkError("The database could not be reached.", { cause: cause as Error });
  }
}

const authDb = {
  collection: (name: string) => {
    if (mongoose.connection.db) return openCollection(name);

    // The adapter asks for its collections while Better Auth is starting, to
    // create their indexes, and that is often before the database has
    // connected. Throwing here would fail Better Auth's setup, which it never
    // repeats, so every page would fail until the server restarted. The index
    // calls wait for the connection instead. Everything else goes through
    // withMongoConnection(), so it always finds the real collection.
    return {
      createIndex: async (...args: Parameters<ReturnType<typeof openCollection>["createIndex"]>) => {
        await connectForIndexes();
        return openCollection(name).createIndex(...args);
      },
      listIndexes: () => ({
        toArray: async () => {
          await connectForIndexes();
          return openCollection(name).listIndexes().toArray();
        },
      }),
    };
  },
} as unknown as Db;
const authClient = {
  startSession: () => mongoose.connection.getClient().startSession(),
  db: (name?: string) => mongoose.connection.getClient().db(name),
} as unknown as MongoClient;

const createMongoAdapter = mongodbAdapter(authDb, { client: authClient });

async function withMongoConnection<Result>(operation: () => Promise<Result>): Promise<Result> {
  // Connects on first use, and tries again if the last attempt failed.
  await connectMongoDB();
  return operation();
}

function createAuthDatabase(options: BetterAuthOptions): DBAdapter {
  const adapter = createMongoAdapter(options);
  return {
    ...adapter,
    create: (data) => withMongoConnection(() => adapter.create(data)),
    findOne: (data) => withMongoConnection(() => adapter.findOne(data)),
    findMany: (data) => withMongoConnection(() => adapter.findMany(data)),
    count: (data) => withMongoConnection(() => adapter.count(data)),
    update: (data) => withMongoConnection(() => adapter.update(data)),
    updateMany: (data) => withMongoConnection(() => adapter.updateMany(data)),
    delete: (data) => withMongoConnection(() => adapter.delete(data)),
    deleteMany: (data) => withMongoConnection(() => adapter.deleteMany(data)),
    consumeOne: (data) => withMongoConnection(() => adapter.consumeOne(data)),
    incrementOne: (data) => withMongoConnection(() => adapter.incrementOne(data)),
    transaction: (callback) => withMongoConnection(() => adapter.transaction(callback)),
  };
}

const googleConfigured = isConfigured(process.env.GOOGLE_CLIENT_ID) && isConfigured(process.env.GOOGLE_CLIENT_SECRET);

const checkAuthAttempt = createAuthAttemptLimiter(process.env.BETTER_AUTH_SECRET ?? "");

export const auth = betterAuth({
  ...getAuthSecurityOptions(process.env),
  database: createAuthDatabase,
  emailAndPassword: {
    enabled: true,
    // Users cannot sign in until their email is verified. Off until Mailjet is
    // fully set up (see isEmailVerificationRequired).
    requireEmailVerification: isEmailVerificationRequired(),
    minPasswordLength: 8,
    resetPasswordTokenExpiresIn: RESET_PASSWORD_TOKEN_TTL_SECONDS,
    revokeSessionsOnPasswordReset: true,
    // Fire-and-forget, like the verification email below: waiting made the
    // answer slower only for addresses that have an account. Better Auth never
    // told the user about a failure here, and sendEmail() still reports it.
    sendResetPassword: async ({ user, url }) => {
      void sendPasswordResetEmail({
        email: user.email,
        name: user.name,
        url,
      }).catch(() => {});
    },
  },
  emailVerification: {
    // Send the verification email right after sign-up, and again whenever an
    // unverified user tries to sign in.
    sendOnSignUp: true,
    sendOnSignIn: true,
    // Once they click the link, log them straight in.
    autoSignInAfterVerification: true,
    expiresIn: 60 * 60,
    // Fire-and-forget, so response time does not reveal whether an address has
    // an account. Failures are already reported by sendEmail().
    sendVerificationEmail: async ({ user, url }) => {
      if (!isEmailConfigured()) {
        reportFailure("verification_email", "mailjet", new Error("Mailjet is not set up"));
        return;
      }
      void sendVerificationEmail({
        email: user.email,
        name: user.name,
        url,
      }).catch(() => {});
    },
  },
  // Google sign-in is only registered when both credentials are set, so a
  // server without them behaves exactly as before.
  socialProviders: googleConfigured
    ? {
        google: {
          clientId: process.env.GOOGLE_CLIENT_ID as string,
          clientSecret: process.env.GOOGLE_CLIENT_SECRET as string,
          // Always show the account chooser instead of silently reusing
          // whichever Google account the browser is signed in to.
          prompt: "select_account" as const,
        },
      }
    : {},
  account: {
    // A Google sign-in joins an existing account with the same email only when
    // Google vouches for the address AND that account's email is verified here
    // (Better Auth's requireLocalEmailVerified default). An unverified
    // password account cannot be taken over by someone who merely registered
    // the address first.
    accountLinking: { enabled: true },
  },
  user: {
    changeEmail: {
      enabled: true,
    },
    deleteUser: {
      enabled: true,
      // Better Auth is the single owner of account deletion. It removes
      // `session`, `account`, and `user`; this hook removes everything else.
      // Living here rather than in a route means the built-in
      // `/api/auth/delete-user` endpoint cascades too, instead of orphaning
      // every TripHistory, UserProfile, Place, Route, and Alert the user made.
      beforeDelete: async (user) => {
        try {
          const summary = await deleteAccountData(user.id);
          console.info(JSON.stringify({ event: "account_cleanup_complete", counts: summary }));
        } catch (error) {
          reportFailure("account_cleanup", "mongodb", error);

          // Fail closed. Throwing here stops Better Auth before it deletes the
          // user, so a partially cleaned account stays reachable and the user
          // can retry — the alternative is auth data gone and application data
          // stranded with no owner to delete it.
          throw new APIError("INTERNAL_SERVER_ERROR", {
            code: "ACCOUNT_CLEANUP_FAILED",
            message:
              "Your data could not be fully removed, so the account was not deleted. Please try again.",
          });
        }
      },
    },
  },
  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      const body = ctx.body as { email?: unknown; newPassword?: unknown; password?: unknown; revokeOtherSessions?: boolean } | undefined;
      const email = body?.email;
      let identity = typeof email === "string" ? email.slice(0, 320) : null;
      if (ctx.path === "/change-password" || ctx.path === "/delete-user" || ctx.path === "/verify-password") {
        const session = await getSessionFromCtx(ctx);
        identity = session?.user.id ?? null;
      }
      if (identity) {
        const attempt = checkAuthAttempt(ctx.path, identity);
        if (attempt && !attempt.allowed) {
          throw new APIError("TOO_MANY_REQUESTS", {
            code: "AUTH_ATTEMPTS_EXCEEDED", message: "Too many attempts. Please wait and try again.",
          }, { "Retry-After": String(attempt.retryAfter) });
        }
      }
      // Both deletion entry points require the current password, even if the
      // built-in endpoint would otherwise accept a fresh session alone.
      // A Google-only account has no password to enter. It is confirmed by a
      // fresh session instead: Better Auth refuses the deletion unless the user
      // signed in within the last 15 minutes.
      if (ctx.path === "/delete-user" && (typeof body?.password !== "string" || !body.password)) {
        const accounts = identity ? await ctx.context.internalAdapter.findAccounts(identity) : [];
        if (accounts.some((account) => account.providerId === "credential")) {
          throw new APIError("BAD_REQUEST", { code: "PASSWORD_REQUIRED", message: "Enter your password to confirm account deletion." });
        }
      }
      const passwordPaths = ["/sign-up/email", "/reset-password", "/change-password", "/set-password"];
      if (!passwordPaths.includes(ctx.path)) return;
      const password = ctx.path === "/sign-up/email" ? body?.password : body?.newPassword;
      if (!isValidPassword(password)) {
        throw new APIError("BAD_REQUEST", { code: "INVALID_PASSWORD", message: PASSWORD_REQUIREMENT_MESSAGE });
      }
      if (ctx.path === "/change-password" && body) body.revokeOtherSessions = true;

      if (ctx.path === "/sign-up/email" && typeof email === "string") {
        const existingUser = await ctx.context.internalAdapter.findUserByEmail(
          email.toLowerCase(),
        );

        if (existingUser?.user) {
          throw new APIError("CONFLICT", {
            code: "EMAIL_ALREADY_EXISTS",
            message: DUPLICATE_EMAIL_MESSAGE,
          });
        }
      }

    }),
  },
});

/** False for accounts created through Google only, which have no password. */
export async function userHasPassword(userId: string) {
  const { internalAdapter } = await auth.$context;
  const accounts = await internalAdapter.findAccounts(userId);
  return accounts.some((account) => account.providerId === "credential");
}
