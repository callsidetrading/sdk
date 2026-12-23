# Changelog

Versions follow [semantic versioning](https://semver.org). The codes on refusals are part of the interface.

## 0.1.0 (GitHub preview)

- Add optional OpenRouter credit top-ups through the Machine Payments Protocol on Tempo.
- Preview quotes, place orders, set stops and limits, and read the portfolio and public calls.
- Limits carry `maxSlippageBps`, how far from the reference price a trade may fill.
- Owner approvals use the `Trade` typed message, covering both the order and the quoted route hash.
- Portfolio responses can omit the reserved `call` field. A buy can return `total_unavailable` when the service
  cannot check the combined account cap.
