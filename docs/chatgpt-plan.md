# Personal ChatGPT plan

A paired daemon accepts POST /chatgpt only with the live tunnel token and a short-lived ticket. It redeems the ticket with its separate device credential at POST /bridge/devices/plan/claim. The service checks the digest of the exact serialized action and binds the current owner and device. A foreground server with just a tunnel token cannot run these operations.

- Take a status snapshot, connect a new or saved account in the system browser, stop a pending authorization, pause use or disconnect.
- List visible models for the selected account. Each reply checks the selected account, model and owner again. The application service verifies private chat membership before issuing an action.
- Send a text turn with a unique ID and bounded prior text. Stop an in-flight turn by ID. A missing completion does not trigger a retry. A fresh, intentional send needs a new ID.

The [OpenAI flow](https://developers.openai.com/siwc/token-sharing-open-source/sign-in) uses a loopback callback. Tokens and the stable host identifier stay in private local state. Only account labels, opaque identifiers, model choices, status and reply text go back to the paired service. Removing local access takes effect even when remote revocation fails. Remove the connection in ChatGPT as well if remote revocation could not be confirmed.
