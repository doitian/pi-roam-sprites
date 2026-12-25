#!/usr/bin/env node
// Takes the triggers from the Sprite into `config/triggers.json`; the ones here before are kept in `triggers.json.bak`.
import { copyFileSync, existsSync, writeFileSync } from "node:fs";
import { BASE, liveTriggers, TRIGGERS } from "./sprite.mjs";

const live = liveTriggers();
if (live === undefined) throw new Error("The Sprite has no triggers yet");
if (existsSync(TRIGGERS)) copyFileSync(TRIGGERS, `${TRIGGERS}.bak`);
writeFileSync(TRIGGERS, `${JSON.stringify(live, null, "\t")}\n`);
writeFileSync(BASE, JSON.stringify(live));
console.log("config/triggers.json is now as on the Sprite");
