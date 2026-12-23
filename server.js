const fs = require("fs");
let tripUpdates = JSON.parse(fs.readFileSync("tripupdates.json", "utf8"));
const tripsData = fs.readFileSync("trips.txt", "utf8");
const tripLines = tripsData.split("\n");
const tripHeaders = tripLines[0].split(",");

const tripIdIndex = tripHeaders.indexOf("trip_id");
const headsignIndex = tripHeaders.indexOf("trip_headsign");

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
                arrivals.push({
                    stopId: stop.stopId,
                    routeId: entity.tripUpdate.trip.routeId,
                    headsign: tripHeadsigns[entity.tripUpdate.trip.tripId] || "Destination unavailable",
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