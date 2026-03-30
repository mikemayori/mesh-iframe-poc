# Mesh Iframe POC Validation

FE needs to preload a hidden Mesh iframe, reuse it without remounting, open it instantly inside the existing cashier modal,
keep the same UX as SwappedConnect, refresh tokens in the background without touching the active iframe, and safely switch/fallback via feature flags.

## Summary

This POC covers the **core architecture correctly**:

- lazy dialog registration
- single controller ownership
- background preload
- no iframe remount at controller level
- hidden-only token refresh
- feature-flag routing
- fallback to SwappedConnect
- event parity wiring

But it is still a **POC**, so a few things are only **simulated** rather than fully proven:

- real iframe reuse in the DOM is **not actually preserved**
- visible and hidden hosts render **separate `MockIframe` React trees**
- `moveToHost()` only updates mock instance state, not an actual DOM node/portal
- open timing `<300ms` is logged, not measured
- success/final settlement is still simulated
- 
![iframe-poc.png](iframe-poc.png)
![iframe-poc-open.png](iframe-poc-open.png)