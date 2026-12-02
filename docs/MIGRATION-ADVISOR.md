# X4 Version Migration Advisor (`npm run migrate:mod`)

The X4 Version Migration Advisor audits legacy extensions targeting older X4 releases against the current `9.00` schemas, `<diff>` simulation, `scriptproperties.xml` vocabulary, and cited Egosoft Breaking Changes rules, and previews or applies only safe 1-to-1 mechanical property renames.

## Usage

Analyze a mod read-only and print a cited Markdown migration report:

```bash
npm run migrate:mod -- path/to/my-mod --corpus path/to/x4-900-unpacked
```

Preview safe mechanical fixes and fail CI (`exit 1`) if any breakages remain:

```bash
npm run migrate:mod -- path/to/my-mod --corpus path/to/x4-900-unpacked --preview-fixes --fail-on-findings --json --out migration-report.json
```

Apply only verified 1-to-1 mechanical renames inside the mod (`content.xml` required; corpus/mod overlap forbidden):

```bash
npm run migrate:mod -- path/to/my-mod --corpus path/to/x4-900-unpacked --apply-fixes
```

## Rule Classes & Safety Guarantees

- **`mechanical_rename`** (`ship.isexceedingmadscore -> ship.madscore.isexceedingmax`, `$resourceprobe.currentbestyield -> $resourceprobe.bestyieldrating`): rewritten ONLY inside live XML attribute literals while leaving XML comments, text content, and unrelated identifier suffixes untouched, then re-parsed and re-linted before any file write.
- **`semantic_replacement`**, **`removed_construct`**, and **`schema_restructure`** (such as `<get_highest_resource_yield>`, `<missiletags>`, `efficiencyupgrades`, and 7.50 `<holomap><radar>` without `<mode>`): explicitly refused from auto-rewrite and reported with exact line/column locations and rule citations for manual migration.
- **Refusal checks:** `--apply-fixes` refuses mods without `content.xml`, refuses overlapping corpus and mod directories, and `--out` refuses writing inside the mod or reference corpus (`exit 2`).
