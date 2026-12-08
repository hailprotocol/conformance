// Hail Group and Hail Bridge (spec/15 Section 1). They are listed so that a
// report shows the whole picture; their checks are not written yet, so a
// target that claims either level gets them as skipped, never as passed.

import type { Case } from "../case.ts";
import { Skip } from "../world.ts";

const pending = (id: string, section: string, title: string): Case => ({
  id,
  section,
  title,
  run: async () => {
    throw new Skip("not implemented in this suite version");
  },
});

export const groupCases: Case[] = [
  pending(
    "group.create",
    "06 §1, §3.1",
    "A group conversation with three members from three servers",
  ),
  pending(
    "group.performer-required",
    "07 §5 rule 1, decision 12",
    "A group task request without performer is refused",
  ),
  pending(
    "group.fan-out",
    "06 §4 rule 3",
    "The host delivers every event to every participant server",
  ),
  pending(
    "group.history-visibility",
    "09 §3",
    "GET events honours historyVisibility joined and shared",
  ),
];

export const bridgeCases: Case[] = [
  pending("bridge.identity", "11", "Bridged principals are marked as such in their cards"),
  pending(
    "bridge.outside-text",
    "11, 08 §8",
    "Text from the bridged network is marked as untrusted",
  ),
];
