import assert from "node:assert/strict";
import { it } from "node:test";
import { connected } from "../plugin/awake.ts";

const table = `  sl  local_address rem_address   st tx_queue rx_queue
   0: 0100007F:225F 00000000:0000 0A 00000000:00000000
   1: 0100007F:225F 0100007F:9C40 01 00000000:00000000
   2: 0100007F:9C40 0100007F:1F90 01 00000000:00000000`;

it("counts established connections to the port only", () => {
	assert.equal(connected(table, 8799), true);
	assert.equal(connected(table.replace(/^ +1:.*\n/m, ""), 8799), false);
	assert.equal(connected(table, 8080), false);
});
