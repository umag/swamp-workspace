# Changelog

## 2026.11.30.1

### Fixed

- Property tests: the host generator no longer produces `xn--` labels that are
  invalid punycode, which made the nightly soak fail at high run counts.

## 2026.11.24.1

### Added

- Initial release: `status`, `open`, `new-tab`, `action`, `config`, `shutdown`
  and `upgrade` over the terminal-browser CLI.
