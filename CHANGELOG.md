# Changelog

## 1.0.0

- Provide the library and the CLI for Patrol Protocol 1.0 code context queries.
- Serve `get_codebase` over MCP with the requested `implementation` or
  `review` profile and the coverage of the analyzed languages, plus
  `get_documentation`.
- Read the `context/1` mirror layout, written by the bridge and only read by the
  service.
