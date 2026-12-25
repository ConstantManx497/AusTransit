require("dotenv").config();
const fs = require("fs");
const path = require("path");
const express = require("express");
const Database = require("better-sqlite3");
const bcrypt = require("bcryptjs");
const session = require("express-session");

const app = express();
app.use(express.json({ limit: "10kb" }));

if (!process.env.SESSION_SECRET || process.env.SESSION_SECRET.length < 32) {
    throw new Error("SESSION_SECRET is missing or too short. Check your .env file.");
}

// Initialize the AusTransit account database.
const dataDirectory = path.join(__dirname, "data");

if (!fs.existsSync(dataDirectory)) {
    fs.mkdirSync(dataDirectory, { recursive: true });
}

const db = new Database(
    path.join(dataDirectory, "austransit.db")
);

db.pragma("journal_mode = WAL");
db.pragma("foreign_keys = ON");

// Create the users table.
db.exec(`
    CREATE TABLE IF NOT EXISTS users (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL COLLATE NOCASE UNIQUE,
        email TEXT NOT NULL COLLATE NOCASE UNIQUE,
        password_hash TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
`);

// Create the saved places table.
db.exec(`
    CREATE TABLE IF NOT EXISTS saved_places (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        name TEXT NOT NULL,
        latitude REAL NOT NULL,
        longitude REAL NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (user_id) REFERENCES users(id)
            ON DELETE CASCADE
    );
`);

// Create the favorite bus stops table.
db.exec(`
    CREATE TABLE IF NOT EXISTS favorite_stops (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        stop_id TEXT NOT NULL,
        stop_name TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(user_id, stop_id),
        FOREIGN KEY (user_id) REFERENCES users(id)
            ON DELETE CASCADE
    );
`);

// Configure persistent login sessions.
const SQLiteStore = require("connect-sqlite3")(session);

app.use(session({
    store: new SQLiteStore({
        db: "sessions.db",
        dir: dataDirectory
    }),
    secret: process.env.SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    cookie: {
        httpOnly: true,
        secure: false,
        sameSite: "lax",
        maxAge: 7 * 24 * 60 * 60 * 1000
    }
}));

// Prevent public access to private database files.
app.use("/data", (req, res) => {
    res.sendStatus(404);
});

// Serve the AusTransit frontend and other public files.
app.use(express.static(__dirname));

const FEED_URL = "https://data.austintexas.gov/download/mqtr-wwpy/text/plain";

// Read GTFS CSV files, including fields containing quoted commas.
function parseCSV(data) {
    const lines = data.trim().split(/\r?\n/);
    if (lines.length === 0) return [];

    function parseLine(line) {
        const fields = [];
        let field = "";
        let quoted = false;

        for (let i = 0; i < line.length; i++) {
            const char = line[i];

            if (char === '"') {
                if (quoted && line[i + 1] === '"') {
                    field += '"';
                    i++;
                } else {
                    quoted = !quoted;
                }
            } else if (char === "," && !quoted) {
                fields.push(field);
                field = "";
            } else {
                field += char;
            }
        }

        fields.push(field);
        return fields;
    }

    const headers = parseLine(lines[0]);

    return lines.slice(1).filter(Boolean).map(line => {
        const values = parseLine(line);
        const record = {};

        headers.forEach((header, index) => {
            record[header] = values[index] ?? "";
        });

        return record;
    });
}

function readGTFSFile(filename) {
    return parseCSV(
        fs.readFileSync(path.join(__dirname, filename), "utf8")
    );
}

// Load the static GTFS data needed by the tracker.
const stopRecords = readGTFSFile("stops.txt");
const tripRecords = readGTFSFile("trips.txt");
const stopTimeRecords = readGTFSFile("stop_times.txt");

const stopNames = new Map();
const tripHeadsigns = new Map();
const scheduledDepartures = new Map();
const tripStopTimes = new Map();

for (const stop of stopRecords) {
    if (stop.stop_id && stop.stop_name) {
        stopNames.set(stop.stop_id, stop.stop_name);
    }
}

for (const trip of tripRecords) {
    if (trip.trip_id && trip.trip_headsign) {
        tripHeadsigns.set(trip.trip_id, trip.trip_headsign);
    }
}

for (const stopTime of stopTimeRecords) {
    const tripId = stopTime.trip_id;
    const stopId = stopTime.stop_id;

    if (!tripId || !stopId) continue;

    const stopTimeEntry = {
        stopId,
        stopName: stopNames.get(stopId) || "Unknown stop",
        arrivalTime: stopTime.arrival_time || "",
        departureTime: stopTime.departure_time || "",
        stopSequence: Number(stopTime.stop_sequence)
    };

    if (!tripStopTimes.has(tripId)) {
        tripStopTimes.set(tripId, []);
    }

    tripStopTimes.get(tripId).push(stopTimeEntry);

    if (stopTime.departure_time) {
        scheduledDepartures.set(
            `${tripId}_${stopId}`,
            stopTime.departure_time
        );
    }
}

for (const tripStops of tripStopTimes.values()) {
    tripStops.sort((a, b) => a.stopSequence - b.stopSequence);
}

// Convert a GTFS service date and time into a Unix timestamp.
// GTFS times may exceed 24:00 when a trip continues past midnight.
function gtfsTimeToTimestamp(serviceDate, gtfsTime) {
    if (!serviceDate || !gtfsTime) return null;

    const year = Number(serviceDate.slice(0, 4));
    const month = Number(serviceDate.slice(4, 6));
    const day = Number(serviceDate.slice(6, 8));

    const [hours, minutes, seconds = 0] = gtfsTime.split(":").map(Number);

    if (![year, month, day, hours, minutes, seconds].every(Number.isFinite)) {
        return null;
    }

    const baseUtc = Date.UTC(
        year,
        month - 1,
        day,
        hours,
        minutes,
        seconds
    );

    let timestamp = baseUtc;

    for (let i = 0; i < 2; i++) {
        const parts = new Intl.DateTimeFormat("en-US", {
            timeZone: "America/Chicago",
            timeZoneName: "longOffset"
        }).formatToParts(new Date(timestamp));

        const offset = parts.find(
            part => part.type === "timeZoneName"
        )?.value;

        const match = offset?.match(/GMT([+-])(\d{2}):(\d{2})/);

        if (!match) return null;

        const sign = match[1] === "+" ? 1 : -1;
        const offsetMinutes = sign * (
            Number(match[2]) * 60 + Number(match[3])
        );

        timestamp = baseUtc - offsetMinutes * 60000;
    }

    return Math.floor(timestamp / 1000);
}

// Live CapMetro data.
let tripUpdates = { entity: [] };

async function refreshTripUpdates() {
    const response = await fetch(FEED_URL);

    if (!response.ok) {
        throw new Error(`Feed request failed: ${response.status}`);
    }

    tripUpdates = await response.json();
}

// Register a new account.
app.post("/api/account/register", async (req, res) => {
    try {
        const { username, email, password } = req.body;

        if (
            typeof username !== "string" ||
            typeof email !== "string" ||
            typeof password !== "string"
        ) {
            return res.status(400).json({
                error: "Please provide a username, email, and password."
            });
        }

        const cleanUsername = username.trim();
        const cleanEmail = email.trim().toLowerCase();

        if (!/^[a-zA-Z0-9_]{3,20}$/.test(cleanUsername)) {
            return res.status(400).json({
                error: "Username must be 3–20 characters and contain only letters, numbers, and underscores."
            });
        }

        if (
            cleanEmail.length > 254 ||
            !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)
        ) {
            return res.status(400).json({
                error: "Please enter a valid email address."
            });
        }

        if (
            password.length < 12 ||
            Buffer.byteLength(password, "utf8") > 72
        ) {
            return res.status(400).json({
                error: "Password must be at least 12 characters and no more than 72 UTF-8 bytes."
            });
        }

        const existingUser = db.prepare(`
            SELECT id FROM users
            WHERE username = ? OR email = ?
        `).get(cleanUsername, cleanEmail);

        if (existingUser) {
            return res.status(409).json({
                error: "That username or email is already registered."
            });
        }

        const passwordHash = await bcrypt.hash(password, 12);

        const result = db.prepare(`
            INSERT INTO users (username, email, password_hash)
            VALUES (?, ?, ?)
        `).run(cleanUsername, cleanEmail, passwordHash);

        req.session.regenerate(error => {
            if (error) {
                console.error("Registration session error:", error);

                return res.status(500).json({
                    error: "Account created, but automatic login failed."
                });
            }

            req.session.userId = Number(result.lastInsertRowid);

            req.session.save(error => {
                if (error) {
                    console.error("Registration session save error:", error);

                    return res.status(500).json({
                        error: "Account created, but automatic login failed."
                    });
                }

                res.status(201).json({
                    message: "Account created successfully.",
                    user: {
                        id: Number(result.lastInsertRowid),
                        username: cleanUsername,
                        email: cleanEmail
                    }
                });
            });
        });
    } catch (error) {
        if (error.code === "SQLITE_CONSTRAINT_UNIQUE") {
            return res.status(409).json({
                error: "That username or email is already registered."
            });
        }

        console.error("Registration failed:", error);

        res.status(500).json({
            error: "Unable to create account."
        });
    }
});

// Log in to an existing account.
app.post("/api/account/login", async (req, res) => {
    try {
        const { identifier, password } = req.body;

        if (
            typeof identifier !== "string" ||
            typeof password !== "string" ||
            identifier.length > 254 ||
            Buffer.byteLength(password, "utf8") > 72
        ) {
            return res.status(400).json({
                error: "Please provide valid login credentials."
            });
        }

        const user = db.prepare(`
            SELECT * FROM users
            WHERE username = ? COLLATE NOCASE
               OR email = ? COLLATE NOCASE
        `).get(identifier.trim(), identifier.trim());

        if (!user || !(await bcrypt.compare(password, user.password_hash))) {
            return res.status(401).json({
                error: "Incorrect username/email or password."
            });
        }

        req.session.regenerate(error => {
            if (error) {
                console.error("Session regeneration failed:", error);

                return res.status(500).json({
                    error: "Unable to log in."
                });
            }

            req.session.userId = user.id;

            req.session.save(error => {
                if (error) {
                    console.error("Session save failed:", error);

                    return res.status(500).json({
                        error: "Unable to log in."
                    });
                }

                res.json({
                    message: "Logged in successfully.",
                    user: {
                        id: user.id,
                        username: user.username,
                        email: user.email
                    }
                });
            });
        });
    } catch (error) {
        console.error("Login failed:", error);

        res.status(500).json({
            error: "Unable to log in."
        });
    }
});

// Log out of the current account.
app.post("/api/account/logout", (req, res) => {
    req.session.destroy(error => {
        if (error) {
            console.error("Logout failed:", error);

            return res.status(500).json({
                error: "Unable to log out."
            });
        }

        res.clearCookie("connect.sid");

        res.json({
            message: "Logged out successfully."
        });
    });
});

// Check whether the visitor is signed in.
app.get("/api/account/me", (req, res) => {
    if (!req.session.userId) {
        return res.json({
            authenticated: false,
            user: null
        });
    }

    const user = db.prepare(`
        SELECT id, username, email, created_at
        FROM users
        WHERE id = ?
    `).get(req.session.userId);

    if (!user) {
        return req.session.destroy(() => {
            res.json({
                authenticated: false,
                user: null
            });
        });
    }

    res.json({
        authenticated: true,
        user
    });
});

// Require users to be signed in.
function requireAuth(req, res, next) {
    if (!req.session.userId) {
        return res.status(401).json({
            error: "You must be signed in to do that."
        });
    }

    next();
}

// Get the signed-in user's saved places.
app.get("/api/account/places", requireAuth, (req, res) => {
    const places = db.prepare(`
        SELECT id, name, latitude, longitude, created_at
        FROM saved_places
        WHERE user_id = ?
        ORDER BY created_at DESC
    `).all(req.session.userId);

    res.json(places);
});

// Save a new place.
app.post("/api/account/places", requireAuth, (req, res) => {
    const { name, latitude, longitude } = req.body;

    if (
        typeof name !== "string" ||
        !name.trim() ||
        name.trim().length > 60 ||
        typeof latitude !== "number" ||
        !Number.isFinite(latitude) ||
        latitude < -90 ||
        latitude > 90 ||
        typeof longitude !== "number" ||
        !Number.isFinite(longitude) ||
        longitude < -180 ||
        longitude > 180
    ) {
        return res.status(400).json({
            error: "Please provide a valid place name and coordinates."
        });
    }

    const result = db.prepare(`
        INSERT INTO saved_places
            (user_id, name, latitude, longitude)
        VALUES (?, ?, ?, ?)
    `).run(
        req.session.userId,
        name.trim(),
        latitude,
        longitude
    );

    res.status(201).json({
        message: "Place saved successfully.",
        id: Number(result.lastInsertRowid)
    });
});

// Delete one of the signed-in user's saved places.
app.delete("/api/account/places/:id", requireAuth, (req, res) => {
    const placeId = Number(req.params.id);

    if (!Number.isInteger(placeId) || placeId <= 0) {
        return res.status(400).json({
            error: "Invalid place ID."
        });
    }

    const result = db.prepare(`
        DELETE FROM saved_places
        WHERE id = ? AND user_id = ?
    `).run(placeId, req.session.userId);

    if (result.changes === 0) {
        return res.status(404).json({
            error: "Saved place not found."
        });
    }

    res.json({
        message: "Place deleted successfully."
    });
});

// Get the signed-in user's favorite bus stops.
app.get("/api/account/stops", requireAuth, (req, res) => {
    const stops = db.prepare(`
        SELECT id, stop_id, stop_name, created_at
        FROM favorite_stops
        WHERE user_id = ?
        ORDER BY created_at DESC
    `).all(req.session.userId);

    res.json(stops);
});

// Add a favorite bus stop.
app.post("/api/account/stops", requireAuth, (req, res) => {
    const { stopId, stopName } = req.body;

    if (
        typeof stopId !== "string" ||
        !stopId.trim() ||
        stopId.length > 100 ||
        typeof stopName !== "string" ||
        !stopName.trim() ||
        stopName.trim().length > 150
    ) {
        return res.status(400).json({
            error: "Please provide a valid stop ID and name."
        });
    }

    try {
        const result = db.prepare(`
            INSERT INTO favorite_stops
                (user_id, stop_id, stop_name)
            VALUES (?, ?, ?)
        `).run(
            req.session.userId,
            stopId.trim(),
            stopName.trim()
        );

        res.status(201).json({
            message: "Favorite stop added.",
            id: Number(result.lastInsertRowid)
        });
    } catch (error) {
        if (error.code === "SQLITE_CONSTRAINT_UNIQUE") {
            return res.status(409).json({
                error: "That stop is already a favorite."
            });
        }

        console.error("Favorite stop error:", error);

        res.status(500).json({
            error: "Unable to save favorite stop."
        });
    }
});

// Remove a favorite bus stop.
app.delete("/api/account/stops/:id", requireAuth, (req, res) => {
    const stopId = Number(req.params.id);

    if (!Number.isInteger(stopId) || stopId <= 0) {
        return res.status(400).json({
            error: "Invalid favorite stop ID."
        });
    }

    const result = db.prepare(`
        DELETE FROM favorite_stops
        WHERE id = ? AND user_id = ?
    `).run(stopId, req.session.userId);

    if (result.changes === 0) {
        return res.status(404).json({
            error: "Favorite stop not found."
        });
    }

    res.json({
        message: "Favorite stop removed."
    });
});

app.get("/", (req, res) => {
    res.send("AusTransit backend is working!");
});

// Return all live arrivals for one stop.
app.get("/arrivals/:stopId", (req, res) => {
    const stopId = String(req.params.stopId).trim();
    const arrivals = [];

    for (const entity of tripUpdates.entity || []) {
        const tripUpdate = entity.tripUpdate;
        if (!tripUpdate) continue;

        const trip = tripUpdate.trip || {};
        const updates = tripUpdate.stopTimeUpdate || [];

        for (const stopUpdate of updates) {
            const predictedTime =
                stopUpdate.departure?.time ??
                stopUpdate.arrival?.time;

            if (stopUpdate.stopId !== stopId || !predictedTime) {
                continue;
            }

            const tripId = trip.tripId;
            const scheduledTime = scheduledDepartures.get(
                `${tripId}_${stopId}`
            );

            const scheduledTimestamp = gtfsTimeToTimestamp(
                trip.startDate,
                scheduledTime
            );

            const delayMinutes = scheduledTimestamp === null
                ? null
                : Math.round(
                    (Number(predictedTime) - scheduledTimestamp) / 60
                );

            arrivals.push({
                stopId,
                tripId,
                scheduledDepartureTime: scheduledTime || null,
                routeId: trip.routeId || null,
                headsign: tripHeadsigns.get(tripId) ||
                    "Destination unavailable",
                delayMinutes,
                departureTimestamp: Number(predictedTime),
                departureTime: new Date(
                    Number(predictedTime) * 1000
                ).toLocaleTimeString("en-US", {
                    hour: "numeric",
                    minute: "2-digit",
                    timeZone: "America/Chicago"
                })
            });
        }
    }

    arrivals.sort(
        (a, b) => a.departureTimestamp - b.departureTimestamp
    );

    res.json(arrivals);
});

// Return every stop on a trip, with live predictions when available.
app.get("/trip-stops/:tripId", (req, res) => {
    const tripId = req.params.tripId;
    const tripStops = (tripStopTimes.get(tripId) || []).map(stop => ({
        ...stop
    }));

    const now = Math.floor(Date.now() / 1000);

    const liveTripUpdate = (tripUpdates.entity || []).find(
        entity => entity.tripUpdate?.trip?.tripId === tripId
    )?.tripUpdate;

    for (const stop of tripStops) {
        const liveStopUpdate = liveTripUpdate?.stopTimeUpdate?.find(
            update => {
                if (update.stopSequence !== undefined &&
                    update.stopSequence !== null) {
                    return Number(update.stopSequence) === stop.stopSequence;
                }

                return update.stopId === stop.stopId;
            }
        );

        const predictedTime =
            liveStopUpdate?.departure?.time ??
            liveStopUpdate?.arrival?.time;

        const predictedTimestamp = predictedTime
            ? Number(predictedTime)
            : null;

        const serviceDate = liveTripUpdate?.trip?.startDate;

        const scheduledTimestamp =
            serviceDate && stop.departureTime
                ? gtfsTimeToTimestamp(serviceDate, stop.departureTime)
                : null;

        stop.scheduledDepartureTimestamp = scheduledTimestamp;
        stop.predictedDepartureTimestamp = predictedTimestamp;

        stop.predictedDepartureTime = predictedTimestamp
            ? new Date(predictedTimestamp * 1000).toLocaleTimeString(
                "en-US",
                {
                    hour: "numeric",
                    minute: "2-digit",
                    timeZone: "America/Chicago"
                }
            )
            : null;

        stop.delayMinutes =
            predictedTimestamp !== null && scheduledTimestamp !== null
                ? Math.round(
                    (predictedTimestamp - scheduledTimestamp) / 60
                )
                : null;
    }

    let mostRecentlyPassedStop = null;

    for (const stop of tripStops) {
        const timestamp =
            stop.predictedDepartureTimestamp ??
            stop.scheduledDepartureTimestamp;

        if (timestamp !== null && timestamp <= now) {
            mostRecentlyPassedStop = stop;
        }
    }

    if (mostRecentlyPassedStop) {
        mostRecentlyPassedStop.isMostRecentlyPassed = true;
    } else if (tripStops.length > 0) {
        tripStops[0].isMostRecentlyPassed = true;
    }

    res.json(tripStops);
});

// Refresh live data immediately and then every 30 seconds.
refreshTripUpdates()
    .catch(error => console.error("Initial feed refresh failed:", error));

setInterval(() => {
    refreshTripUpdates()
        .catch(error => console.error("Feed refresh failed:", error));
}, 30000);

app.listen(3000, () => {
    console.log("AusTransit server running at http://localhost:3000");
});