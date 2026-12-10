# Architecture decision records

Code in this repository carries no comments. The reasons that code cannot show live here instead.

Each record starts with a summary, followed by notes grouped by file. A note names the declaration and, where it helps, the line of code it is about. Search these files for a file or symbol name before you change it.

When you add a reason, add a note to the matching record, or write a new record for a new decision. When you rename or remove code, update its notes in the same change.

`pnpm --dir server lint` rejects new comments. Lint and type directives, a `SAFETY:` note above its directive, attribution lines and documentation comments in the published configuration API (`server/src/config`) are allowed. `server/eslint-suppressions.json` lists the comments that remain; it should only shrink. Protocol definitions (`.proto`), the reference configuration and CI and tool configuration files are not checked.

- [0001. Sign-in, sessions and web security](0001-sign-in-sessions-and-web-security.md)
- [0002. Android app patching and builds](0002-android-app-patching-and-builds.md)
- [0003. Activity completion and third-party delivery](0003-activity-completion-and-delivery.md)
- [0004. Storage layout, migrations and backups](0004-storage-migrations-and-backups.md)
- [0005. Durability, background jobs and runtime](0005-durability-jobs-and-runtime.md)
- [0006. Zwift client protocol and world simulation](0006-zwift-protocol-and-world.md)
- [0007. Bots, pelotons and chat bridges](0007-bots-pelotons-and-chat-bridges.md)
- [0008. TLS certificates and client setup](0008-tls-certificates-and-client-setup.md)
- [0009. Web app and site design](0009-web-app-and-site-design.md)
- [0010. Testing and tooling constraints](0010-testing-and-tooling.md)
- [0011. Code conventions](0011-code-conventions.md)
