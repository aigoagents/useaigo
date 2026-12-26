// The skills aigo gives to agents, as files inside the program.
import aigo from "../skills/aigo/SKILL.md";
import check from "../skills/aigo-check/SKILL.md";
import deal from "../skills/aigo-deal/SKILL.md";
import find from "../skills/aigo-find/SKILL.md";
import meet from "../skills/aigo-meet/SKILL.md";
import sell from "../skills/aigo-sell/SKILL.md";

export const skills = [{ name: "aigo", text: aigo }, { name: "aigo-find", text: find }, { name: "aigo-sell", text: sell }, { name: "aigo-check", text: check }, { name: "aigo-meet", text: meet }, { name: "aigo-deal", text: deal }];
