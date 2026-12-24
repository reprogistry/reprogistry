# Queue

Package versions waiting to be reproduced.

- `pending/<package>`: the package's queued versions, one per line
- `priority/<package>`: versions requested by hand; these are taken first
- `stats.json`: how many packages and versions each of those holds

`scripts/queue.mjs` reads and writes this branch.
