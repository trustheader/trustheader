---
kind: explanation
reader: integrator
---

# Secure relay

The relay is an optional HTTPS API that sends application mail through the platform's Email Sending
binding without giving the application an account token. It is not an SMTP server.

## What runs

Two Workers are involved. `relay` serves the API on its own hostname and holds the sending binding.
`relay_control` has no public route and checks credentials, limits and state. Bootstrap deploys
neither, so an operator deploys them separately.

## Credentials

An administrator issues credentials on the **Relay** page. Each one is limited to one sending domain,
an exact list of envelope recipients and between 1 and 60 sends a minute. The value is shown once.
The sending domain must be the domain of the deployment's `RELAY_FROM_ADDRESS`.

## Sending

Send `POST /v1/send` to the relay hostname with the credential as a bearer token and a JSON body
with `from`, `to`, `subject` and `text`. The subject and text together may be at most 256 KiB.

| Response | Meaning |
| --- | --- |
| `202` with `providerAcceptance` | The provider accepted the message. This is not proof of delivery. |
| `202` with `deliveryState: "uncertain"` | The message may or may not have been sent. |
| `400` | The request is invalid, or the sender, recipient or size is not allowed. |
| `401` | The credential was not accepted. |
| `422` or `429` | The provider refused the message, or a rate or daily limit was reached. |
| `503` | The relay is unavailable. |

Never send again after an uncertain result unless a provider lookup proves that the first attempt was
not accepted, because a retry can deliver the message twice.
