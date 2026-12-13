import type { Person } from '../../api/types';

/** Option value of the picker entry that starts a new person. */
const NEW_PERSON = '__new__';

interface FacePersonPickerProps {
  people: Person[];
  /** The person the face belongs to now, left out of the choices. */
  currentId?: string;
  placeholder: string;
  onPick: (personId: string) => void;
  onNewPerson: () => void;
}

/** Choose who a face is: someone already known, or a new person. */
export function FacePersonPicker({
  people,
  currentId,
  placeholder,
  onPick,
  onNewPerson,
}: FacePersonPickerProps) {
  const choices = people.filter((p) => p.id !== currentId);
  return (
    <select
      aria-label={placeholder}
      value=""
      onChange={(event) => {
        const value = event.target.value;
        if (value === NEW_PERSON) onNewPerson();
        else if (value) onPick(value);
      }}
    >
      <option value="">{placeholder}</option>
      {choices.map((person) => (
        <option key={person.id} value={person.id}>
          {person.name || 'Unnamed person'}
        </option>
      ))}
      <option value={NEW_PERSON}>New person…</option>
    </select>
  );
}
