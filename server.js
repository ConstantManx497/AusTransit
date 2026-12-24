const fs = require("fs");
let tripUpdates = JSON.parse(fs.readFileSync("tripupdates.json", "utf8"));
const stopTimesData = fs.readFileSync("stop_times.txt", "utf8");
const stopTimeLines = stopTimesData.split("\n");
const stopTimeHeaders = stopTimeLines[0].split(",");
const stopsData = fs.readFileSync("stops.txt", "utf8");
const stopLines = stopsData.split("\n");
const stopHeaders = stopLines[0].split(",");

const stopIdIndex = stopHeaders.indexOf("stop_id");
const stopNameIndex = stopHeaders.indexOf("stop_name");

const stopNames = {};

stopLines.slice(1).forEach(line => {
    const columns = line.split(",");

    const stopId = columns[stopIdIndex]?.trim();
    const stopName = columns[stopNameIndex]?.trim();

    if (stopId && stopName) {
        stopNames[stopId] = stopName;
    }
});
const scheduledTripIdIndex = stopTimeHeaders.indexOf("trip_id");
const scheduledStopIdIndex = stopTimeHeaders.indexOf("stop_id");
const scheduledArrivalIndex = stopTimeHeaders.indexOf("arrival_time");
const tripsData = fs.readFileSync("trips.txt", "utf8");
const tripLines = tripsData.split("\n");
const tripHeaders = tripLines[0].split(",");

const tripIdIndex = tripHeaders.indexOf("trip_id");
const headsignIndex = tripHeaders.indexOf("trip_headsign");
const scheduledArrivals = {};

stopTimeLines.slice(1).forEach(line => {
    const columns = line.split(",");

    const tripId = columns[scheduledTripIdIndex]?.trim();
    const stopId = columns[scheduledStopIdIndex]?.trim();
    const arrivalTime = columns[scheduledArrivalIndex]?.trim();

    if (tripId && stopId && arrivalTime) {
        scheduledArrivals[`${tripId}_${stopId}`] = arrivalTime;
    }
});

function gtfsTimeToTimestamp(serviceDate, arrivalTime) {
    if (!serviceDate || !arrivalTime) return null;

    const year = Number(serviceDate.slice(0, 4));
    const month = Number(serviceDate.slice(4, 6));
    const day = Number(serviceDate.slice(6, 8));

    const [hours, minutes, seconds] = arrivalTime.split(":").map(Number);

    const baseUtc = Date.UTC(
        year, month - 1, day, hours, minutes, seconds
    );

    let timestamp = baseUtc;

    for (let i = 0; i < 2; i++) {
        const parts = new Intl.DateTimeFormat("en-US", {
            timeZone: "America/Chicago",
            timeZoneName: "longOffset"
        }).formatToParts(new Date(timestamp));

        const offset = parts.find(part => part.type === "timeZoneName").value;
        const match = offset.match(/GMT([+-])(\d{2}):(\d{2})/);

        if (!match) return null;

        const sign = match[1] === "+" ? 1 : -1;
        const offsetMinutes = sign * (
            Number(match[2]) * 60 + Number(match[3])
        );

        timestamp = baseUtc - offsetMinutes * 60000;
    }

    return Math.floor(timestamp / 1000);
}

const tripHeadsigns = {};

tripLines.slice(1).forEach(line => {
    const columns = line.split(",");

    const tripId = columns[tripIdIndex]?.trim();
    const headsign = columns[headsignIndex]?.trim();

    if (tripId && headsign) {
        tripHeadsigns[tripId] = headsign;
    }
});
const express = require("express");
const app = express();
const FEED_URL = "https://data.austintexas.gov/download/mqtr-wwpy/text/plain";

async function refreshTripUpdates() {
    const response = await fetch(FEED_URL);

    if (!response.ok) {
        throw new Error(`Feed request failed: ${response.status}`);
    }

    tripUpdates = await response.json();
}

app.use(express.static(__dirname));

app.get("/", (req, res) => {
    res.send("AusTransit backend is working!");
});

app.get("/arrivals", (req, res) => {
    res.json(tripUpdates);
});

app.get("/arrivals/:stopId", (req, res) => {
    const stopId = String(req.params.stopId).trim();

    const arrivals = [];

    tripUpdates.entity.forEach(entity => {
        const updates = entity.tripUpdate?.stopTimeUpdate || [];

        updates.forEach(stop => {
            if (stop.stopId === stopId && stop.arrival) {
                const tripId = entity.tripUpdate.trip.tripId;
                const scheduledTime = scheduledArrivals[`${tripId}_${stop.stopId}`];

                const scheduledTimestamp = gtfsTimeToTimestamp(
                    entity.tripUpdate.trip.startDate,
                    scheduledTime
                );

                const delayMinutes = scheduledTimestamp === null
                    ? null
                    : Math.round((Number(stop.arrival.time) - scheduledTimestamp) / 60);
                arrivals.push({
                    stopId: stop.stopId,
                    tripId: entity.tripUpdate.trip.tripId,
                    scheduledArrivalTime: scheduledArrivals[`${entity.tripUpdate.trip.tripId}_${stop.stopId}`] || null,
                    routeId: entity.tripUpdate.trip.routeId,
                    headsign: tripHeadsigns[entity.tripUpdate.trip.tripId] || "Destination unavailable",
                    delayMinutes: delayMinutes,
                    arrivalTimestamp: Number(stop.arrival.time),
                    arrivalTime: new Date(Number(stop.arrival.time) * 1000).toLocaleTimeString("en-US", {
                    hour: "numeric",
                    minute: "2-digit",
                    timeZone: "America/Chicago"
                    })
                });
            }
        });
    });

    arrivals.sort((a, b) => a.arrivalTimestamp - b.arrivalTimestamp);

    res.json(arrivals);
});

app.get("/trip-stops/:tripId", (req, res) => {
    const tripId = req.params.tripId;

    const tripStops = [];

    stopTimeLines.slice(1).forEach(line => {
        const columns = line.split(",");

        const currentTripId = columns[scheduledTripIdIndex]?.trim();

        if (currentTripId === tripId) {
            const stopId = columns[scheduledStopIdIndex]?.trim();
            const stopName = stopNames[stopId] || "Unknown stop";
            const arrivalTime = columns[scheduledArrivalIndex]?.trim();
            const stopSequence = Number(
                columns[stopTimeHeaders.indexOf("stop_sequence")]
            );

            tripStops.push({
                stopId,
                stopName,
                arrivalTime,
                stopSequence
            });
        }
    });
    const liveTripUpdate = tripUpdates.entity.find(
        entity => entity.tripUpdate?.trip?.tripId === tripId
    )?.tripUpdate;

    tripStops.forEach(stop => {
        const liveStopUpdate = liveTripUpdate?.stopTimeUpdate?.find(
            update => update.stopId === stop.stopId
        );

        const predictedTime =
            liveStopUpdate?.arrival?.time ??
            liveStopUpdate?.departure?.time;

        const predictedTimestamp = predictedTime
            ? Number(predictedTime)
            : null;

        const scheduledTimestamp = gtfsTimeToTimestamp(
            liveTripUpdate?.trip?.startDate,
            stop.arrivalTime
        );

        stop.predictedArrivalTimestamp = predictedTimestamp;

        stop.predictedArrivalTime = predictedTimestamp
            ? new Date(predictedTimestamp * 1000).toLocaleTimeString("en-US", {
                hour: "numeric",
                minute: "2-digit",
                timeZone: "America/Chicago"
            })
            : null;

        stop.delayMinutes = predictedTimestamp && scheduledTimestamp !== null
            ? Math.round((predictedTimestamp - scheduledTimestamp) / 60)
            : null;
    });

    tripStops.sort((a, b) => a.stopSequence - b.stopSequence);

    res.json(tripStops);
});

refreshTripUpdates()
    .then(() => console.log("Live CapMetro data loaded!"))
    .catch(error => console.error("Feed refresh failed:", error));

setInterval(() => {
    refreshTripUpdates()
        .catch(error => console.error("Feed refresh failed:", error));
}, 30000);

app.listen(3000, () => {
    console.log("AusTransit server running at http://localhost:3000");
});