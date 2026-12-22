# The outbox and the handoff to the write guard

This is contract C8 of effort 0012 (tnwks-coe): what the seal plugin gives, and
what the write guard answers. It is the proposal of the plugin side. A change
of it changes both sides.

## The outbox

Each call that seals writes its files into one new folder of the workspace:

```
seal-outbox/<request id>/<path in tnwks-ops>
```

- The request ID is a UUID in lowercase. It is in the tool result, in the seal
  record of the Gateway log and in the call to the guard.
- The agent copies each file with no change of a byte to its path in the
  clone, commits all of them in one commit, and adds the trailer
  `Seal-Request: <request id>`.
- The agent removes the folder after the push. The plugin removes it only when
  the call fails.

## The call

One request for each call of the tool with the action seal, rotate or create.
The action card makes no file, so it makes no request to the guard.

```
POST <guard.url of the plugin config>
Authorization: Bearer <content of guard.tokenFile>
Content-Type: application/json
```

```json
{
  "version": 1,
  "request_id": "00000000-0000-4000-8000-000000000000",
  "action": "rotate",
  "target": "example-target",
  "card_id": null,
  "files": [
    {
      "path": "kubernetes/apps/example/app/example.sops.yaml",
      "sha256": "<64 lowercase hex characters>"
    }
  ]
}
```

| Field | Rule |
| --- | --- |
| version | 1. The guard refuses another number |
| action | seal, rotate or create |
| target | A name of the target list |
| card_id | The approval ID, a UUID in lowercase, for a call that needed a card. null for a call that needed none |
| files | One entry for each copy of the target, in the order of the list. The digest is the sha256 of the bytes of the file |

The body holds no value and no ciphertext.

**The approval ID.** OpenClaw gives a plugin the decision of a card, and not the
ID of the card. So the plugin makes an ID of its own when the owner answers
allow-once. The same ID is in the seal record of that call. A call that needed a
card and has no approval fails in the plugin, so it never reaches the guard.

## The answer

The guard answers with status 200 and this body, and only after it stored the
digests:

```json
{ "request_id": "00000000-0000-4000-8000-000000000000", "result": "accepted" }
```

- Each other status, body or redirect, and no answer in 15 seconds, is a
  refusal. The plugin then removes the outbox folder, keeps the store entry and
  fails the call with the code `guard-failed`.
- The same request ID with the same body gets the same answer. The same request
  ID with another body gets status 409.
- The plugin does not try again. The agent makes a new call, with a new ID.

## What the guard must do on its side

- Take this call from the Gateway only. The bearer value is in a Secret that
  the Gateway container and the guard mount, and that no sandbox gets.
- Compare each path with the copies of the target in the target list of main.
- Log the request ID, the target, the paths and the digests, and not the
  Authorization header.

## Open

- The name of the URL and of the Secret comes from the write guard side.
