import "server-only";

import { NextResponse } from "next/server";

/**
 * What a piece of the app's work answers with, before it is a response.
 *
 * Planning, pricing and saving a trip are used by an API route and by the
 * assistant. Both check who is asking first and pass the user's ID on, so the
 * work itself never checks the session again. It does check that the user owns
 * what they ask for.
 */
export type ServiceResult = {
  status: number;
  body: Record<string, unknown>;
  headers?: Record<string, string>;
};

export function refuse(status: number, message: string, headers?: Record<string, string>): ServiceResult {
  return { status, body: { success: false, message }, headers };
}

export function toResponse({ status, body, headers }: ServiceResult) {
  return NextResponse.json(body, { status, headers });
}
