# nhtsa-vehicle-safety-mcp-server - Directory Structure

Generated on: 2026-12-30 00:34:27

```text
nhtsa-vehicle-safety-mcp-server/
├── .claude-plugin/
│   └── plugin.json
├── .codex-plugin/
│   ├── mcp.json
│   └── plugin.json
├── .github/
│   ├── ISSUE_TEMPLATE/
│   │   ├── bug_report.yml
│   │   ├── config.yml
│   │   └── feature_request.yml
│   ├── workflows/
│   │   └── codeql.yml
│   ├── CODE_OF_CONDUCT.md
│   ├── CONTRIBUTING.md
│   ├── FUNDING.yml
│   └── SECURITY.md
├── .vscode/
│   ├── extensions.json
│   └── settings.json
├── changelog/
│   ├── 0.1.x/
│   ├── 0.10.x/
│   ├── 0.11.x/
│   ├── 0.12.x/
│   ├── 0.13.x/
│   ├── 0.14.x/
│   ├── 0.2.x/
│   ├── 0.3.x/
│   ├── 0.4.x/
│   ├── 0.5.x/
│   ├── 0.6.x/
│   ├── 0.7.x/
│   ├── 0.8.x/
│   ├── 0.9.x/
│   └── template.md
├── claude-plans/
├── docs/
│   └── design.md
├── framework-skills/
│   ├── add-app-tool/
│   │   └── SKILL.md
│   ├── add-prompt/
│   │   └── SKILL.md
│   ├── add-resource/
│   │   └── SKILL.md
│   ├── add-service/
│   │   └── SKILL.md
│   ├── add-skill/
│   │   └── SKILL.md
│   ├── add-test/
│   │   └── SKILL.md
│   ├── add-tool/
│   │   └── SKILL.md
│   ├── api-auth/
│   │   └── SKILL.md
│   ├── api-canvas/
│   │   └── SKILL.md
│   ├── api-config/
│   │   └── SKILL.md
│   ├── api-context/
│   │   └── SKILL.md
│   ├── api-errors/
│   │   └── SKILL.md
│   ├── api-linter/
│   │   └── SKILL.md
│   ├── api-mirror/
│   │   └── SKILL.md
│   ├── api-services/
│   │   ├── references/
│   │   │   ├── graph.md
│   │   │   ├── llm.md
│   │   │   └── speech.md
│   │   └── SKILL.md
│   ├── api-telemetry/
│   │   └── SKILL.md
│   ├── api-testing/
│   │   └── SKILL.md
│   ├── api-utils/
│   │   ├── references/
│   │   │   ├── formatting.md
│   │   │   ├── parsing.md
│   │   │   └── security.md
│   │   └── SKILL.md
│   ├── api-workers/
│   │   └── SKILL.md
│   ├── code-simplifier/
│   │   └── SKILL.md
│   ├── design-mcp-server/
│   │   └── SKILL.md
│   ├── field-test/
│   │   └── SKILL.md
│   ├── git-wrapup/
│   │   └── SKILL.md
│   ├── maintenance/
│   │   └── SKILL.md
│   ├── orchestrations/
│   │   ├── workflows/
│   │   │   ├── field-test-fix.md
│   │   │   ├── fix-wrapup-release.md
│   │   │   ├── greenfield-build.md
│   │   │   └── maintenance-release.md
│   │   └── SKILL.md
│   ├── polish-docs-meta/
│   │   ├── references/
│   │   │   ├── agent-protocol.md
│   │   │   ├── package-meta.md
│   │   │   ├── readme.md
│   │   │   └── server-json.md
│   │   └── SKILL.md
│   ├── release-and-publish/
│   │   └── SKILL.md
│   ├── release-pr-review/
│   │   └── SKILL.md
│   ├── report-issue-framework/
│   │   └── SKILL.md
│   ├── report-issue-local/
│   │   └── SKILL.md
│   ├── security-pass/
│   │   └── SKILL.md
│   ├── setup/
│   │   └── SKILL.md
│   ├── techniques/
│   │   ├── references/
│   │   │   └── outline-on-overflow.md
│   │   └── SKILL.md
│   └── tool-defs-analysis/
│       └── SKILL.md
├── scripts/
│   ├── build-changelog.ts
│   ├── build.ts
│   ├── check-dependency-specifiers.ts
│   ├── check-docs-sync.ts
│   ├── check-framework-antipatterns.ts
│   ├── check-skill-versions.ts
│   ├── check-skills-sync.ts
│   ├── clean-mcpb.ts
│   ├── clean.ts
│   ├── devcheck.ts
│   ├── install-otel.ts
│   ├── lint-mcp.ts
│   ├── lint-packaging.ts
│   ├── list-skills.ts
│   ├── release-github.ts
│   ├── split-changelog.ts
│   └── tree.ts
├── skills/
│   └── nhtsa-vehicle-safety-guide/
│       └── SKILL.md
├── src/
│   ├── config/
│   │   └── server-config.ts
│   ├── mcp-server/
│   │   └── tools/
│   │       ├── definitions/
│   │       │   ├── decode-vin.tool.ts
│   │       │   ├── get-safety-ratings.tool.ts
│   │       │   ├── get-vehicle-safety.tool.ts
│   │       │   ├── lookup-vehicles.tool.ts
│   │       │   ├── search-bulletins.tool.ts
│   │       │   ├── search-complaints.tool.ts
│   │       │   ├── search-crash-reports.tool.ts
│   │       │   ├── search-investigations.tool.ts
│   │       │   └── search-recalls.tool.ts
│   │       ├── document-page.ts
│   │       └── request-cap.ts
│   ├── services/
│   │   └── nhtsa/
│   │       ├── bulk-metadata.ts
│   │       ├── bulletins.ts
│   │       ├── complaint-cache.ts
│   │       ├── complaint-summary.ts
│   │       ├── crash-reports.ts
│   │       ├── date-range.ts
│   │       ├── flat-file.ts
│   │       ├── format.ts
│   │       ├── investigation-match.ts
│   │       ├── investigation-status.ts
│   │       ├── make-lookup.ts
│   │       ├── nhtsa-service.ts
│   │       ├── product-years.ts
│   │       ├── rating-details.ts
│   │       ├── recall-completion.ts
│   │       ├── recall-index.ts
│   │       ├── recall-text.ts
│   │       ├── record-id.ts
│   │       ├── safety-documents.ts
│   │       ├── safety-rating-schema.ts
│   │       ├── search-text.ts
│   │       └── types.ts
│   └── index.ts
├── tests/
│   ├── config/
│   │   └── server-config.test.ts
│   ├── helpers/
│   │   ├── content.ts
│   │   ├── crash-csv.ts
│   │   ├── fake-deadlines.ts
│   │   ├── hostile.ts
│   │   └── investigation-list.ts
│   ├── mcp-server/
│   │   └── tools/
│   │       ├── definitions/
│   │       │   ├── decode-vin-edge.tool.test.ts
│   │       │   ├── decode-vin.tool.test.ts
│   │       │   ├── get-safety-ratings.tool.test.ts
│   │       │   ├── get-vehicle-safety-edge.tool.test.ts
│   │       │   ├── get-vehicle-safety.tool.test.ts
│   │       │   ├── investigation-status.test.ts
│   │       │   ├── lookup-vehicles-edge.tool.test.ts
│   │       │   ├── lookup-vehicles.tool.test.ts
│   │       │   ├── recall-filters.test.ts
│   │       │   ├── safety-documents.test.ts
│   │       │   ├── search-bulletins.tool.test.ts
│   │       │   ├── search-complaints.tool.test.ts
│   │       │   ├── search-crash-reports.tool.test.ts
│   │       │   ├── search-investigations-edge.tool.test.ts
│   │       │   ├── search-investigations.tool.test.ts
│   │       │   ├── search-recalls-edge.tool.test.ts
│   │       │   └── search-recalls.tool.test.ts
│   │       └── request-cap.test.ts
│   ├── prompts/
│   ├── resources/
│   ├── services/
│   │   └── nhtsa/
│   │       ├── complaint-cache.test.ts
│   │       ├── date-range.test.ts
│   │       ├── flat-file.test.ts
│   │       ├── format.test.ts
│   │       ├── investigation-match.test.ts
│   │       ├── nhtsa-service-edge.test.ts
│   │       ├── nhtsa-service.test.ts
│   │       ├── rating-details.test.ts
│   │       ├── recall-index.test.ts
│   │       ├── search-text.test.ts
│   │       └── types.test.ts
│   ├── tools/
│   ├── bulk-freshness.test.ts
│   ├── error-envelope.test.ts
│   ├── index.http-session.test.ts
│   ├── index.session-mode.test.ts
│   ├── index.skills.test.ts
│   ├── input-aliases.test.ts
│   ├── live-makes.test.ts
│   ├── packaging.test.ts
│   ├── recall-completion.test.ts
│   ├── recall-text.test.ts
│   ├── search-names.test.ts
│   ├── security.test.ts
│   └── vehicle-identifiers.test.ts
├── .dockerignore
├── .env.example
├── .gitattributes
├── .gitignore
├── .mcpbignore
├── AGENTS.md
├── biome.json
├── bun.lock
├── bunfig.toml
├── CHANGELOG.md
├── CITATION.cff
├── CLAUDE.md
├── devcheck.config.json
├── Dockerfile
├── LICENSE
├── manifest.json
├── mcp.json
├── package.json
├── plugin.json
├── README.md
├── server.json
├── tsconfig.build.json
├── tsconfig.json
├── tsconfig.scripts.json
└── vitest.config.ts
```

_Note: This tree excludes files and directories matched by .gitignore and default patterns._
