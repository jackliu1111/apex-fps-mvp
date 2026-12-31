export function renderRecordingRows(list, rows, items, createRow, updateRow) {
  const ids = new Set(items.map(item => item.id));
  for (const [id, row] of rows) {
    if (!ids.has(id)) {
      row.remove();
      rows.delete(id);
    }
  }
  const order = items.map(item => {
    let row = rows.get(item.id);
    if (!row) {
      row = createRow(item);
      rows.set(item.id, row);
    }
    updateRow(row, item);
    return row;
  });
  if (order.length === list.children.length && order.every((row, i) => list.children[i] === row)) return;
  const focused = list.ownerDocument?.activeElement;
  const restore = focused && list.contains(focused);
  list.replaceChildren(...order);
  if (restore && list.contains(focused)) focused.focus({preventScroll: true});
}
