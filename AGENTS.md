# BeatYield — Agent & Developer Guidelines

## Browser Support Policy
- **Browser Support:** Target modern Desktop Chromium (Chrome / Edge on macOS & Windows) on `http://localhost` (or HTTPS), as required by the Web Bluetooth API (`navigator.bluetooth`) for live Polar BLE Heart Rate streaming. Native `<dialog>`, CSS `color-scheme: dark`, Screen Wake Lock API, and Web Audio API are used directly without legacy browser polyfills.

## Privacy & Data Safety
- Never commit `data/beatyield.db` or `.env*` files; all personal heart rate streams and Concept2 OAuth tokens remain local on disk.
