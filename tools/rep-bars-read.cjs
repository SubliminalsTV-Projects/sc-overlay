// Electron half of `npm run probe:reppage` — decode a still and read the bar boxes out of it.
// Not run by hand: tools/rep-probe.mts spawns it and reads the JSON off stdout. It exists as a
// separate process for the same reason the app has one, namely that only a process with a
// bitmap can answer this, and it requires the app's own reader so the probe and the live path
// can never measure differently.
//
//   electron.exe tools/rep-bars-read.cjs <image> <cards.json>
//   electron.exe tools/rep-bars-read.cjs --batch <jobs.json>     jobs = [{ image, cards }, ...]
//
// The batch form is what `test:reppage` uses: one Electron start for every fixture still rather
// than one each. It prints `REPBARS-BATCH [<bars>, ...]`, in job order.
const { app, nativeImage } = require("electron");
const fs = require("node:fs");
const { readBars, pixelsOf } = require("../electron/rep-bars.cjs");

function read(image, cards) {
  const img = nativeImage.createFromPath(image);
  const { width } = img.getSize();
  if (!width) throw new Error("could not decode " + image);
  return readBars(pixelsOf(img), cards, width);
}

app.on("ready", () => {
  try {
    if (process.argv[2] === "--batch") {
      const jobs = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));
      console.log("REPBARS-BATCH " + JSON.stringify(jobs.map((j) => read(j.image, j.cards))));
    } else {
      const cards = JSON.parse(fs.readFileSync(process.argv[3], "utf8"));
      console.log("REPBARS " + JSON.stringify(read(process.argv[2], cards)));
    }
  } catch (e) {
    console.log("REPBARS-ERROR " + JSON.stringify(String((e && e.message) || e)));
  }
  app.quit();
});
