# Graphview

A local harness built on Pi Durable (the durable agent harness from the Pi project), so runs survive crashes and reboots, that runs a software project as a graph of agent sessions. It is fully separate from any Pi install: its own credentials and settings. An Architect chat designs the graph; each node has input/output contracts checked by commands; checkpoints and an inbox keep a human in the loop; when an upstream output changes, downstream nodes re-run like a build system.

Status: design stage. Nothing is implemented yet.

![Mockup](docs/screenshot.png)

- [Design plan](docs/plan.md)
- [Live clickable mockup](https://quentin2006.github.io/graphview/mockup.html)

License: MIT
