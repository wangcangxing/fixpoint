/**
 * Find the last place in a streaming answer that can be cut safely, so the chat
 * bubble can render the finished prefix once and only re-render what is still
 * being written.
 *
 * Why it exists: the bubble used to call `setBody(full)` on every frame, i.e.
 * re-parse the WHOLE answer and rebuild every node every 120ms. Past a few
 * thousand characters the second half of a stream spent each frame rebuilding DOM
 * that had already existed for a while — the transcript crawled, and replacing the
 * nodes threw away the user's text selection and inner scroll position.
 *
 * Why the fence check: C sources are full of blank lines. Cutting at a blank line
 * that sits inside an open ``` block would hand `renderMarkdown` half a code block
 * (it closes fences at EOF and colours whatever it got), then the next frame would
 * append the rest as a second block. So a blank line only counts while we are NOT
 * inside a fence. Fence detection matches the renderer: a line whose first
 * non-space characters are ``` — including a ``` that only appears inside a C
 * string, which is the same limitation the renderer already has.
 *
 * `stable + tail` is always byte-identical to `text`. Pure, no DOM, no state:
 * `verify/stream-blocks-unit.mjs` imports this file in plain Node.
 */
export function splitStreamBlocks(text) {
  const source = String(text ?? '')
  let inFence = false
  let boundary = 0 // offset just past the last blank line that was outside a fence
  let offset = 0
  while (offset < source.length) {
    const newline = source.indexOf('\n', offset)
    const end = newline === -1 ? source.length : newline
    const line = source.slice(offset, end)
    if (/^\s*```/.test(line)) {
      inFence = !inFence
    } else if (!inFence && !line.trim()) {
      // The blank line itself stays in `stable`: "a\n\n" + "b" reads exactly like
      // "a\n\nb", and a trailing blank line is where the renderer stops anyway.
      boundary = Math.min(end + 1, source.length)
    }
    offset = end + 1
  }
  return { stable: source.slice(0, boundary), tail: source.slice(boundary) }
}

// app.js is a classic script and runs BEFORE this module (modules are deferred), so
// it looks the function up on `window` lazily instead of importing it. Keeping the
// export as well lets the unit test use a normal `import`.
if (typeof window !== 'undefined') window.__streamBlocks = { splitStreamBlocks }
