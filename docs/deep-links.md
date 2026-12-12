# Deep links

Graphview keeps the current project, graph, selected node, and panel tab in the browser URL. Copy the URL to share a view or reload it later:

```text
/p/<project-id>/g/<graph-name>/n/<node-id>?tab=node
```

The node segment is omitted when no node is selected. The `tab` parameter is `chat` for the Architect panel or `node` for the node panel. Opening a project or graph, selecting a node, or changing tabs creates a browser history entry, so Back and Forward restore previous views.

Links to projects, graphs, or nodes that no longer exist fall back to the available project or graph view. Older notification links that use `?project=…&graph=…&node=…` continue to open.
