# Changelog

## Unreleased (2026-09-20)

- A `program` sent as a JSON string is parsed instead of refused; a string that is not a JSON object still gets the "expected object" error
- `send_feedback`: the model reports a gap or a fault in Rhylthyme itself to the maintainers. Tool errors that are not the caller's doing, and searches that find nothing, point at it. No IP address, account or token is kept
- A skill per endpoint over the MCP Skills extension (SEP-2640): `rhylthyme-schedule`, `rhylthyme-kitchen`, `rhylthyme-lab`, `rhylthyme-events`, `rhylthyme-gym`, built from the guides the server already serves
- Server instructions say what the server does not do (taking down a published link, deleting a saved program, starting or recording a run, calendar export, finding the best possible schedule) and that catalog entries, imports and contributed runs are other people's text
- `@modelcontextprotocol/server`, `@modelcontextprotocol/client` and `mcp-handler` 2.6.0 (from 2.1 / 2.2)
- Caught up with the hosted server: Wellknown status events relayed to Slack (`wellknown-events.js`), the `subscriptions/listen` time limit, and the renderer's `look` colour override
- **License changed from MIT to Apache-2.0**, matching the specification, the command-line tool, the examples and the timeline engine. Versions published before this date remain available under MIT
- OAuth 2.1 resource server (Supabase Auth is the authorization server); account tools no longer need a pasted token in clients that can connect an account
- `tools/list` cut from about 9,300 to about 3,600 model-facing tokens; long descriptions moved to the `rhylthyme://guide/tools` resource
- `python/`: the `rhylthyme-mcp` PyPI package is now a stdio bridge to the hosted server (0.1.1; 0.1.2 corrects its license metadata)
- Claude plugin marketplace (`.claude-plugin/marketplace.json`, `plugins/rhylthyme/`)
- `static/js/timeline-render.js` synced to `@rhylthyme/timeline` 2.0.0-beta.10 (from 2.0.0-beta.8): every forward dependency arrow is an S, level at both ends, and stays inside the plot near its edges; backward and in-flight arrows curve instead of drawing straight lines

## v1.3.0 (2026-09-09)

Repository synchronized with the code running at mcp.rhylthyme.com.

- Five endpoints from one implementation: `/mcp` plus `/kitchen/mcp`, `/lab/mcp`, `/events/mcp`, `/gym/mcp`, each adding a one-shot tool and a random pick
- New tools: `validate_program` (coded findings with fix hints), `analyze_schedule` (makespan, critical chain, resource-conflict windows, wall-clock anchoring), `preview_timeline`, `search_public_recipes`, `load_public_recipe`, `login`, `list_my_programs`, `load_program`, `save_program`, `get_renderer_source`
- `visualize_schedule` validates before publishing and refuses invalid programs by default (`allowInvalid` overrides); returns markdown preview, inline PNG and live URL
- `import_from_source` adds Cooklang, Opentrons and Benchling sources and explains when a token is needed
- Tools registered with titles and MCP annotations; structured output on validation, analysis, search and publication; server `instructions` at initialize
- Resources (`rhylthyme://schema/program`, `rhylthyme://guide/authoring`, five example programs) and the `plan_schedule` prompt
- Timeline renderer draws cross-track dependency arrows and marks indefinite, variable and manual steps
- Tests: SDK in-memory transport and HTTP entry point, no network
- `mcp-api/server.json` registry manifest; standalone runner, Dockerfile and `vercel.json` updated

## v1.0.0 (2026-03-11)

- Initial release
- Tools: `visualize_schedule`, `import_from_source`, `create_environment`
- Streamable HTTP transport via `mcp-handler`
- Deployable standalone or as a Vercel serverless function
