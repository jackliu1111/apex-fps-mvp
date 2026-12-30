// Package site also embeds the minimal shared modules needed by review-room.
package site

import "embed"

//go:embed local-helper-client.mjs recording-client.mjs recording-delivery-status.mjs media-time.mjs ui-feedback.mjs
var RoomCutAssets embed.FS
