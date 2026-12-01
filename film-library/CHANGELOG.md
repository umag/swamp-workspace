# Changelog

## 2026.12.01.1

### Fixed

- Property test: the title generator no longer emits tracker-TLD words (Net,
  Club, Info, ...) that the parser legitimately strips as domains (soak seed
  -735509305, counterexample `"Aaaa Net"`). A deterministic regression test pins
  the behaviour.

### Changed

- `release.ts` exports `TRACKER_TLDS` (same domain-strip regex, no behaviour
  change) so the property test derives its TLD filter from it.

## 2026.10.25.10

- Repo-wide republish; no functional change.

## 2026.10.15.9

### Changed

- Repo-wide maintenance release: version bump to republish the current source.
  No schema change.

## 2026.10.15.8

### Changed

- Repo-wide maintenance release: version bump to republish the current source.
  No schema change.

## 2026.10.15.7

### Changed

- Repo-wide maintenance release: version bump to republish the current source.
  No schema change.

## 2026.10.15.6

### Changed

- Repo-wide maintenance release: version bump to republish the current source.
  No schema change.

## 2026.10.15.5

### Changed

- Repo-wide maintenance release: version bump to republish the current source.
  No schema change.

## 2026.10.15.4

### Changed

- Repo-wide maintenance release: version bump to republish the current source.
  No schema change.

## 2026.10.15.3

### Changed

- Repo-wide maintenance release: version bump to republish the current source.
  No schema change.

## 2026.10.15.2

### Changed

- Repo-wide maintenance release: version bump to republish the current source.
  No schema change.

## 2026.10.15.1

### Changed

- Repo-wide maintenance release: version bump to republish the current source.
  No schema change.

## 2026.10.08.1

- Initial release: `scan` (bounded SSH listing, classification, release-name
  parsing), `resolve` (Jev-decided TMDB ids, Jev kind classification, open
  question batches), `catalog` (film facts, dimensions, worklists, summary) and
  the `@magistr/film-library-refresh` workflow.
