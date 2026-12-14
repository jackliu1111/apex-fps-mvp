import assert from "node:assert/strict";
import {test} from "node:test";
import {parseInvitation} from "../web/invitation.mjs";

const origin = "https://review.fpslocalcut.top";
const legacy = "https://www.fpslocalcut.top:8443";
const room = "aaaa-123_BBBBBBB";
const path = "/?room=" + room;

test("a copied invitation fills the link and separate passphrase on either entry", () => {
  for (const from of [origin, legacy]) for (const to of [origin, legacy]) {
    const link = from + path;
    assert.deepEqual(parseInvitation(link + "\n房间口令：aBc12345", to), {room, link, pass: "aBc12345"});
    assert.equal(parseInvitation(link, to).pass, undefined);
  }
});

test("only use the ID of an invitation to the same service", () => {
  const local = "http://127.0.0.1:18811";
  assert.equal(parseInvitation(local + path, local).room, room);
  assert.equal(parseInvitation(local + path, origin), null);
  assert.equal(parseInvitation(origin + path, local), null);
  for (const link of [
    "", "invalid", origin + "/?room=123", origin + "/other" + path,
    origin + ".invalid" + path, origin + "@invalid.example" + path,
    "https://admin@review.fpslocalcut.top" + path, "http://review.fpslocalcut.top" + path,
  ]) assert.equal(parseInvitation(link, origin), null);
});
