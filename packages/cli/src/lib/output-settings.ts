// Must be the first import of the CLI: the color library picks its level while it
// is being imported, and it knows FORCE_COLOR and --no-color but not NO_COLOR.
import { loadConfig } from "./config";
import { preferJsonOutput } from "./utils";

const { output } = loadConfig();
if (process.env.NO_COLOR || !output.color) process.env.FORCE_COLOR = "0";
preferJsonOutput(output.json);
