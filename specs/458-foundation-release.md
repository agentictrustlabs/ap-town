# 458 • Foundation release of ap-town

Agentic Primitives Foundation stewards the public project. The release uses the standard MIT license for
original material the contributors can license. Retain existing copyright holders and third-party notices,
document project governance and keep hosted services, credentials, branding and operator authority separate.
A source release makes no changes to live infrastructure or on-chain control.

## Town portal

- Distribute both sample towns with an empty operator list. Regenerate the bundled manifests from YAML.
  Keep one-click sign-in off in every shipped environment.
- The Home marks a demo token with `made_by: "demo-persona"`. The dedicated demo client uses audience
  `demo-web`. Treat either signal on a verified token as demo access. No demo session may read operator
  amounts, even if an address is later added to the manifest.
- Allow an isolated demonstration to opt into the visitor portal with an explicit `TOWN_DEPLOYMENT`
  of `development` and a `DEMO_CONNECT` handle only when its operator list is empty. If a deployment combines both settings, hide the demo option and deny demo
  sessions. Leave the separate operations credential and real Home sign-in available.
- Check both release manifests, the Worker configuration, the public API and the signed-token gate in
  offline tests. Preserve the explicit operator path with a synthetic non-demo account.

## Worker deployment boundary (Core 448 §0, §D, §P)

- Check the template and each Worker TOML before a release build. Require one explicit,
  declared environment for every package deployment and secret upload. Reject unreviewed
  configuration overrides, retained variables, demo signing material and enabled demo
  authentication. Validate every binding name before the first upload. Never log values.
- Preserve local Worker development and isolated tests. An offline check cannot verify
  remote secrets or chain authority. Operators must check both before any production use.

## Custodian credentials

Keep any demo roster public-only. Reject private signing fields in public manifests
and reject key material in the roster. A failed check reports only the path.
Keep local secret files outside source archives. The clerk provisioning script may print
public addresses. Context vault binding requires an explicit operator-supplied credential file.

## Reference: smart-agent patterns to port

No new capability or code import. The town uses its existing verified Home token and manifest checks.

## Evaluator exclusion

Keep the candidate private until release review. A normal frozen install uses public packages
and must exclude the evaluator, including historical builds and private review archives.
The locked developer kit may advertise a peer only with optional metadata. Reject a pin,
alias, resolution, snapshot or accessible installation, including in the kit's own context.
Run the check before CI installation and again with installed dependencies. Exercise a clean
frozen install and update the dependency notice digest when the lock changes.

The snapshot omits operator Worker configuration. Start with `wrangler.example.toml` and provide
your own bindings, routes, migrations, environment values and accounts. Treat any demonstration
addresses or identifiers as public. A local test cannot establish that a past key was revoked.

## Workflow controls

Apply spec 448 rule 12 to all workspace installs in CI and scheduled checks. Require the
tracked lockfile, a frozen install with lifecycle scripts disabled, actions pinned by full
commit and read-only repository access. Keep checkout credentials out of subsequent commands.
A failing command must fail the job even when its output is saved for review. Verify these
properties offline before the install step. This covers checked-in workflows only.
