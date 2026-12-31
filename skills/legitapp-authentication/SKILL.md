---
name: legitapp-authentication
description: Authenticate sneakers, handbags, watches and other luxury goods from photos with LegitApp. Use when a user asks if an item is real or fake.
---

# LegitApp Authentication

LegitApp's human authenticators review photos of an item and return `authentic`, `replica` or `inconclusive`. You collect the photos, submit them through the LegitApp MCP server, and report the result.

## Rules

- Submitting spends the account's tokens. Tell the user the cost and turnaround time, and get a clear yes before each submission.
- Never state whether an item is authentic yourself. Report a result only when `status` is `completed`.
- Submit only photos of the user's own item. Do not edit or generate photos, or use pictures from the internet.
- Never ask for the developer key in the conversation, and never print it.

## Setup

1. Connect the MCP server `https://mcp.legitapp.com/mcp` (Streamable HTTP) with the header `Authorization: Bearer <developer key>`. Keys come from https://developer.legitapp.com/. For Sandbox, use `https://mcp-a7zu.legitapp.com/mcp` and a key from https://developer-sandbox.legitapp.com/.
2. To upload photo files, Node.js 18 or later must be available and `LEGITAPP_DEVELOPER_SECRET` must be set in the environment. For Sandbox, also set `LEGITAPP_MCP_URL` to the Sandbox address.

If the LegitApp tools are missing, tell the user to finish the setup and stop.

## 1. Identify the item

Ask for the category, brand and model if the user has not given them. Then call `list_categories`, `search_brands` and `search_models`. If several models match, ask the user to choose.

## 2. Request the photos

Call `get_requirements`. Then tell the user which photos to take, using each slot's `title` and `description`. Share `example_image_url` where there is one.

- Every slot with `required: true` needs a photo. A submission needs 6–30 photos in total.
- Slots with `box_related: true` show the original box or something that comes with it. They are never required. Ask whether the user has the box. If not, skip these slots and continue.
- Ask for original JPEG or PNG photos, up to 10 MiB each. In chat apps, sending the photo as a file avoids compression.
- A long edge of at least 1,600 px is recommended.
- Photos should be sharp, well lit and show one view each.

Look at each photo before you upload it. If it is blurred or shows the wrong part, ask for another one.

## 3. Upload the photos

**You have the photo files.** Run the script in this skill's folder:

```bash
node scripts/upload-photos.mjs photo1.jpg photo2.jpg photo3.jpg
```

It prints one JSON object:

```json
{
  "photos": [{ "path": "photo1.jpg", "image_url": "https://...", "width": 3024, "height": 4032, "warnings": [] }],
  "rejected": [{ "path": "photo2.jpg", "error_code": "IMAGE_INVALID", "message": "..." }]
}
```

| Exit code | Meaning |
| --- | --- |
| `0` | Every photo was uploaded. |
| `1` | Some photos were not uploaded. Read each `error_code` in `rejected`. |
| `2` | The upload stopped early, for example because of the setup. Read the message. Photos listed in `photos` can still be used. |

For `IMAGE_INVALID`, `IMAGE_TOO_LARGE` and `FILE_UNREADABLE`, ask the user for another file. For any other code, the photo itself may be fine: run the script again with only those paths.

Use the script instead of `create_photo_uploads`, which requires you to copy long form fields by hand.

**You have public image URLs.** Call `import_photos_from_urls`, up to 6 URLs per call.

**You have neither.** Call `create_upload_link` and send the link to the user. They choose the item and upload the photos on that page. The account is charged when they submit, and the cheapest standard turnaround applies. The price is the one in effect when they submit, so it can differ from today's quote. Before you send the link, tell the user this and give the `token_cost` options from `get_requirements`. If you do not know the item, say that the cost depends on the item they choose. Get a clear yes, then go to step 5.

Photos with a long edge below 1,600 px receive a `LOW_RESOLUTION` warning. Ask for the original once. If the user does not have it, you can continue.

## 4. Confirm and submit

1. Show the turnaround options with their `token_cost`, and let the user choose. Call `get_token_balance` to check that the balance is enough.
2. Summarize the item, the number of photos, the turnaround time and the cost. Wait for a clear yes.
3. Call `submit_authentication` with the approved cost in `expected_token_cost`, a new `idempotency_key`, and a `photo_slot_id` for every photo. For an extra photo, use the closest slot.
4. Give the user the `authentication_id` and the time in `expected_by`.

| Error | What to do |
| --- | --- |
| `PRICE_CHANGED` | Tell the user the new cost and ask again. |
| `MISSING_REQUIRED_PHOTOS` | Ask for the photos in `details.missing`. |
| `INSUFFICIENT_BALANCE` | In Production, give the user `details.top_up_url`. Do not top up for them. The link does not apply to Sandbox; ask LegitApp for test tokens there. |
| `DAILY_LIMIT_REACHED` | Tell the user when the limit resets. |
| `IDEMPOTENCY_KEY_REUSED` | An earlier submission with this key succeeded. Find it with `list_authentications`. Do not submit the same item again with a new key. |
| Timeout, `BUSY` or `INTERNAL_ERROR` | Submit again with the same `idempotency_key` and the same input. The user is not charged twice. |

## 5. Wait for the result

If your client supports MCP Events, subscribe to `authentication.updated`. Otherwise, check with `get_authentication` every few minutes, or when the user asks. Do not submit again because the result is taking time.

No event is sent when an upload link expires, and events stop after 60 days. If you are still waiting then, check with `get_authentication`.

After the developer key is rotated, call `events/subscribe` again immediately with the new key and the last `cursor` you received. Deliveries for the old key stop without a notice.

When `status` is:

- **`awaiting_upload`**: the user has not submitted photos through the link yet. The link works until `expires_at`. If the user sends you the photos instead, call `get_authentication` again just before you submit them. Continue only if the status is still `awaiting_upload` or `expired`, and tell the user not to use the link as well, because that would be a second charge.
- **`expired`**: the link was not used in time and no longer accepts photos. Ask whether the user still wants to submit. If so, follow step 3 again before you create a new link, including the cost and a clear yes.
- **`checker_pending`**: the review is in progress.
- **`user_pending`**: check `action_required`.
  - `upload_photos`: ask the user for the photos described in `photo_request`, upload them with the script or from public URLs as in step 3, then call `add_photos` with the `photo_request.id`. If `photo_request` lists `photo_slots`, set `photo_slot_id` on every photo. If none matches a photo, use the closest one. There is no extra charge. Never create a new upload link for extra photos: it starts a second, paid authentication. If you cannot get the files or public URLs and the authentication came from an upload link, ask the user to open the same link again before it expires.
  - `unsupported_request`: the authenticators asked for a video, which cannot be sent here. Ask the user to contact LegitApp.
- **`completed`**: report the result.
- **`cancelled`**: tell the user that no result will be given.

Call `cancel_authentication` only when the user asks for it. It works only while the authenticators are waiting for photos, and it cannot be undone.

## 6. Report the result

| `result` | Say |
| --- | --- |
| `authentic` | LegitApp's authenticators found the item authentic. |
| `replica` | LegitApp's authenticators found the item to be a replica. |
| `inconclusive` | The authenticators could not reach a conclusion from the photos. This does not mean the item is a replica. Say so, and mention a refund only if `refunded` is `true`. |

Include `certificate_url` when it is present. Sandbox does not return one.
