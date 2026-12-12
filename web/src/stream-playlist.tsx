import { useState } from "react";
import { closestCenter, DndContext, KeyboardSensor, pointerWithin, PointerSensor, useSensor, useSensors } from "@dnd-kit/core";
import type { CollisionDetection } from "@dnd-kit/core";
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { IconGripVertical, IconPlayerPlayFilled, IconPlus, IconTrash } from "@tabler/icons-react";
import { Button } from "./components/ui/button";
import { FileName } from "./file-name";
import { formatDuration } from "./format";
import { messages } from "./i18n";
import { player } from "./player";
import type { Track } from "./player";

type PlayerState = ReturnType<typeof player.snapshot>;
const detectTrack: CollisionDetection = args => args.pointerCoordinates ? pointerWithin(args) : closestCenter(args);

function TrackRow({ track, state, selected, onSelect }: {
  track: Track; state: PlayerState; selected: boolean; onSelect: (selected: boolean) => void;
}) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } =
    useSortable({ id: track.id, disabled: state.controlling });
  return (
    <tr ref={setNodeRef} className="track-row" style={{ transform: CSS.Transform.toString(transform), transition }}
      data-dragging={isDragging || undefined} aria-current={state.currentId === track.id || undefined}>
      <td className="track-checkbox-cell">
        <input type="checkbox" className="size-4" checked={selected} disabled={state.controlling}
          aria-label={messages.selectTrack(track.file.name)}
          onChange={event => onSelect(event.currentTarget.checked)} />
      </td>
      <td>
        <div className="track-name-cell">
          <Button type="button" size="icon-sm" variant="ghost" className="drag-handle" disabled={state.controlling}
            ref={setActivatorNodeRef} {...attributes} {...listeners} aria-label={messages.reorderTrack(track.file.name)}>
            <IconGripVertical aria-hidden="true" />
          </Button>
          <FileName className="track-name" name={track.file.name} />
        </div>
      </td>
      <td className="track-duration">{track.duration === undefined ? "—" : formatDuration(track.duration)}</td>
      <td className="track-action-cell">
        <div className="track-actions">
          <Button type="button" size="icon-sm" variant="ghost" disabled={state.controlling || !state.devices.some(device => device.state === "online")}
            aria-label={messages.playTrack(track.file.name)} title={messages.playTrack(track.file.name)}
            onClick={() => void player.playTrack(track.id)}><IconPlayerPlayFilled aria-hidden="true" /></Button>
          <Button type="button" size="icon-sm" variant="ghost" className="track-delete" disabled={state.controlling}
            aria-label={messages.removeTrack(track.file.name)} title={messages.removeAudio}
            onClick={() => void player.removeTracks(track.id)}><IconTrash aria-hidden="true" /></Button>
        </div>
      </td>
    </tr>
  );
}

export function StreamPlaylist({ state, onAdd }: { state: PlayerState; onAdd: () => void }) {
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const selectedIds = state.tracks.filter(track => selected.has(track.id)).map(track => track.id);
  const allSelected = selectedIds.length > 0 && selectedIds.length === state.tracks.length;
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
  const trackName = (id: string | number) => state.tracks.find(track => track.id === id)?.file.name ?? String(id);
  return (
    <DndContext sensors={sensors} collisionDetection={detectTrack} accessibility={{
      screenReaderInstructions: { draggable: messages.drag.instructions },
      announcements: {
        onDragStart: ({ active }) => messages.drag.start(trackName(active.id)),
        onDragOver: ({ active, over }) => over && over.id !== active.id
          ? messages.drag.over(trackName(active.id), trackName(over.id)) : undefined,
        onDragEnd: ({ active, over }) => over ? messages.drag.end(trackName(active.id)) : messages.drag.cancel(trackName(active.id)),
        onDragCancel: ({ active }) => messages.drag.cancel(trackName(active.id)),
      },
    }} onDragEnd={({ active, over }) => { if (over) player.reorder(String(active.id), String(over.id)); }}>
      <SortableContext items={state.tracks.map(track => track.id)} strategy={verticalListSortingStrategy}>
        <div className="playlist">
          <div className="playlist-toolbar">
            <span>{messages.deviceDownload.selectedFiles(selectedIds.length)}</span>
            <div className="flex items-center gap-2">
              <Button type="button" size="sm" variant="ghost" disabled={state.controlling || selectedIds.length === 0}
                onClick={async () => { await player.removeTracks(selectedIds); setSelected(new Set()); }}>
                <IconTrash aria-hidden="true" />{messages.removeSelected}
              </Button>
              <Button type="button" size="sm" disabled={state.controlling} onClick={onAdd}>
                <IconPlus data-icon="inline-start" aria-hidden="true" />{messages.addAudio}
              </Button>
            </div>
          </div>
          <table className="stream-table" aria-label={messages.playlist}>
            <colgroup><col className="track-selection-column" /><col /><col className="track-duration-column" /><col className="track-action-column" /></colgroup>
            <thead><tr>
              <th scope="col" className="track-checkbox-cell">
                <input type="checkbox" className="size-4" checked={allSelected} disabled={state.controlling}
                  aria-label={messages.selectAllTracks}
                  ref={node => { if (node) node.indeterminate = selectedIds.length > 0 && !allSelected; }}
                  onChange={event => setSelected(event.currentTarget.checked ? new Set(state.tracks.map(track => track.id)) : new Set())} />
              </th>
              <th scope="col">{messages.deviceDownload.fileName}</th>
              <th scope="col">{messages.deviceDownload.duration}</th>
              <th scope="col"><span className="sr-only">{messages.removeAudio}</span></th>
            </tr></thead>
            <tbody>{state.tracks.map(track => <TrackRow key={track.id} track={track} state={state} selected={selected.has(track.id)}
              onSelect={checked => setSelected(current => {
                const next = new Set(current);
                if (checked) next.add(track.id);
                else next.delete(track.id);
                return next;
              })} />)}</tbody>
          </table>
        </div>
      </SortableContext>
    </DndContext>
  );
}
