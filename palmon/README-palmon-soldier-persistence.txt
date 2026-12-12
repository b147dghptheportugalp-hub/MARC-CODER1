PALMON — KEEP TAMED SOLDIERS AFTER MAP CHANGES
==============================================

FIX
---
Map rotation previously reset the soldiers array to one starter Recruit. The
updated client now keeps every living tamed soldier owned by the local player
when a new map is deployed. Their soldier type, current health, position and ID
are retained. Wild enemies, hostile enemies, bots and map-only effects are
still refreshed for the new map. The starter Recruit is created only when the
player has no surviving tamed soldiers.

The map-change message now confirms how many tamed soldiers were kept.

INSTALL
-------
Replace BOTH index.html and server.js in your Palmon project with the files in
this ZIP. server.js is included unchanged from the current anti-cheat build so
the client and server package stay together.

From Git Bash in the project folder:

  git add index.html server.js
  git commit -m "Keep tamed soldiers across map changes"
  git push

Render will deploy after the push.

TEST
----
Recruit or tame at least two soldiers, wait for the next map rotation, and
confirm that all living tamed soldiers remain in your army. They should keep
their soldier types and current health. Wild soldiers and the map scenery
should refresh normally.

CHECKS
------
- Inline JavaScript syntax check: passed.
- server.js Node syntax check: passed.
- HTML parser check: passed.
- Live multiplayer test on Render: not performed here.
