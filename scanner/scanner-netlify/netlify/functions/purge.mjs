// Deletes requests and reports older than 12 months. Runs daily at 08:00 UTC (3 AM Eastern in winter).
import { purge } from "../../src/core.mjs"

export default async () => { console.log("purged", await purge()) }

export const config = { schedule: "0 8 * * *" }
