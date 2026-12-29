import { Schema, model, models } from "mongoose";
import { COUNTRY_OPTIONS, DEFAULT_COUNTRY } from "@/lib/country-config";

const TripLocationSchema = new Schema(
  {
    label: {
      type: String,
      required: true,
    },
    lat: {
      type: Number,
      required: true,
    },
    lng: {
      type: Number,
      required: true,
    },
    dwellMinutes: {
      type: Number,
      min: 0,
      max: 60,
      default: undefined,
    },
  },
  { _id: false },
);

const RouteSnapshotSchema = new Schema(
  {
    routeId: {
      type: String,
      required: true,
    },
    rank: {
      type: Number,
      required: true,
    },
    distanceKm: {
      type: Number,
      required: true,
    },
    travelDurationMin: {
      type: Number,
      default: null,
    },
    dwellDurationMin: {
      type: Number,
      default: 0,
    },
    durationMin: {
      type: Number,
      required: true,
    },
    // How much of the route is on toll roads, from 0 to 1. Absent when it
    // isn't known, as on records from before it was stored. That isn't 0.
    tollShare: {
      type: Number,
      min: 0,
      max: 1,
      default: undefined,
    },
    // The route on the map, in the compact form lib/route-line writes. Only
    // routeOptions have one: selectedRoute is one of them, found by its ID.
    line: {
      type: String,
      default: undefined,
    },
    // The same as a list of points, on trips saved before `line`.
    coords: {
      type: [[Number]],
      default: undefined,
    },
    legs: {
      type: [Schema.Types.Mixed],
      default: [],
    },
  },
  { _id: false },
);

/**
 * Snapshot of the vehicle the user picked, with the fare range as estimated at
 * the time. Stored by value rather than by reference so a later change to the
 * rate table never rewrites what someone was shown.
 */
const SelectedVehicleSchema = new Schema(
  {
    vehicleRateId: {
      type: Schema.Types.ObjectId,
      ref: "VehicleRate",
    },
    provider: {
      type: String,
      required: true,
    },
    vehicleType: {
      type: String,
      required: true,
    },
    displayName: {
      type: String,
      required: true,
    },
    maxPassengers: {
      type: Number,
      required: true,
    },
    estimatedFareLow: {
      type: Number,
      required: true,
    },
    estimatedFareHigh: {
      type: Number,
      required: true,
    },
    estimatedDurationMin: {
      type: Number,
      default: null,
    },
    currency: {
      type: String,
      default: "BDT",
    },
    // Where the saved fare came from, and why if it is a fallback. Null on
    // plans saved before this was recorded.
    fareSource: {
      type: String,
      enum: ["pathao_api", "rate_card", null],
      default: null,
    },
    fareSourceNote: {
      type: String,
      default: null,
    },
  },
  { _id: false },
);

/**
 * Weather/traffic reading captured at the moment the user confirmed a
 * vehicle. Stored by value so the Trip Summary page can show "what it was
 * like when you booked" without re-querying OpenWeather/TomTom — a snapshot,
 * not a live-updating reading.
 */
const SelectionWeatherSchema = new Schema(
  {
    source: {
      type: String,
      enum: ["route_midpoint", "dhaka_fallback"],
    },
    // Whether this was the weather at the time or a forecast for the
    // departure. Absent on older snapshots, which were always current.
    kind: {
      type: String,
      enum: ["current", "forecast"],
      default: "current",
    },
    forecastFor: { type: Date, default: null },
    temperatureCelsius: { type: Number },
    precipitationMmPerHour: { type: Number },
    windKmh: { type: Number },
    visibilityMeters: { type: Number, default: null },
    severityScore: { type: Number },
    severityBand: {
      type: String,
      enum: ["low", "moderate", "severe"],
    },
  },
  { _id: false },
);

const SelectionTrafficSchema = new Schema(
  {
    congestionIndexPercent: { type: Number },
    congestionLevel: {
      type: String,
      enum: ["low", "moderate", "high", "severe"],
    },
    isPeakHour: { type: Boolean },
    durationInTrafficMin: { type: Number },
    baselineDurationMin: { type: Number },
  },
  { _id: false },
);

const SelectionSnapshotSchema = new Schema(
  {
    weather: { type: SelectionWeatherSchema, default: null },
    weatherUnavailable: { type: Boolean, default: false },
    traffic: { type: SelectionTrafficSchema, default: null },
    trafficUnavailable: { type: Boolean, default: false },
    capturedAt: { type: Date, default: null },
  },
  { _id: false },
);

const TripHistorySchema = new Schema(
  {
    userId: {
      type: String,
      required: true,
    },
    routeId: {
      type: Schema.Types.ObjectId,
      ref: "Map_route",
    },
    origin: {
      type: Schema.Types.Mixed,
      required: true,
    },
    destination: {
      type: Schema.Types.Mixed,
      required: true,
    },
    stops: {
      type: [TripLocationSchema],
      default: [],
    },
    // The country this trip was planned in, snapshotted at creation for the
    // same reason selectedVehicle is stored by value: a user who later switches
    // their profile to another country must not have their past trips
    // re-render in the wrong currency and service area.
    country: {
      type: String,
      enum: COUNTRY_OPTIONS,
      default: DEFAULT_COUNTRY,
    },
    passengerCount: {
      type: Number,
      min: 1,
      max: 8,
      default: 1,
    },
    // Whether the search avoided toll roads. Absent on older records, which
    // didn't.
    avoidTolls: {
      type: Boolean,
      default: false,
    },
    departureMode: {
      type: String,
      enum: ["now", "scheduled"],
      default: "now",
    },
    scheduledAt: {
      type: Date,
      default: null,
    },
    // The IANA zone at the origin. `scheduledAt` is an instant; this is what
    // turns it back into the clock time the user chose. Null on records written
    // before it was stored, which read back in the country's default zone.
    timeZone: {
      type: String,
      default: null,
    },
    routeOptions: {
      type: [RouteSnapshotSchema],
      default: [],
    },
    selectedRoute: {
      type: RouteSnapshotSchema,
      default: null,
    },
    selectedVehicle: {
      type: SelectedVehicleSchema,
      default: null,
    },
    // Weather/traffic snapshot taken at the moment selectedVehicle was
    // confirmed. Null until a vehicle is confirmed.
    selectionSnapshot: {
      type: SelectionSnapshotSchema,
      default: null,
    },
    // When the user actually confirmed a vehicle — distinct from
    // completedAt/createdAt, which are set when the route search happened.
    selectedAt: {
      type: Date,
      default: null,
    },
    distanceKm: {
      type: Number,
      default: null,
    },
    durationMin: {
      type: Number,
      default: null,
    },
    // No longer written. It used to default to the moment of the search,
    // which recorded every search as a finished journey. Older rows keep the
    // value; nothing reads it.
    completedAt: {
      type: Date,
      default: null,
    },
  },
  {
    timestamps: true,
  },
);

// Every list of a user's history is "this user's rows, newest first", with or
// without a date range: recent searches, the monthly groups, saved plans and
// the home page's suggestions. Without this each one scans the user's rows and
// sorts them in memory.
TripHistorySchema.index({ userId: 1, createdAt: -1 });

// Upcoming trips: the home page's count and the scheduled-trips list both ask
// for this user's scheduled rows after now, in departure order.
TripHistorySchema.index({ userId: 1, departureMode: 1, scheduledAt: 1 });

export default models.TripHistory || model("TripHistory", TripHistorySchema);
