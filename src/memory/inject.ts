import type { MemoryConfig } from "../config.js";
import { renderMemory } from "../util/segments.js";
import type {
  InjectedPersonMemory,
  MemoryPerson,
  MemoryScene,
  MemorySectionData,
} from "./types.js";
import { friendSessionKey, groupSessionKey, personOwnerKey } from "./types.js";
import type { MemoryStore } from "./store.js";

/** Load session memory first, followed by people present in the recent prompt window. */
export async function buildMemorySection(o: {
  peerId: number;
  scene: MemoryScene;
  people: MemoryPerson[];
  store: MemoryStore;
  config: MemoryConfig;
}): Promise<MemorySectionData | undefined> {
  const visibilitySessionKey =
    o.scene === "group"
      ? groupSessionKey(o.peerId)
      : friendSessionKey(o.peerId);
  const selectedPeople = o.people.slice(0, o.config.maxPeople);
  const personKeys = selectedPeople.map((person) =>
    personOwnerKey(person.senderId),
  );

  const [sessionItems, personItems] = await Promise.all([
    o.scene === "group"
      ? o.store.readOwner("session", visibilitySessionKey, {
          visibilitySessionKey,
          limit: o.config.maxItemsPerSession,
        })
      : Promise.resolve([]),
    o.store.readPeople(
      personKeys,
      visibilitySessionKey,
      o.config.maxItemsPerPerson,
    ),
  ]);
  const people: InjectedPersonMemory[] = selectedPeople.map((person) => ({
    ...person,
    items: personItems.get(personOwnerKey(person.senderId)) ?? [],
  }));
  if (
    sessionItems.length === 0 &&
    people.every((person) => !person.items.length)
  )
    return undefined;

  const mutableSession = [...sessionItems];
  const mutablePeople = people.map((person) => ({
    ...person,
    items: [...person.items],
  }));
  const prefix = "## 你记得的事\n";
  const render = () =>
    `${prefix}${renderMemory({
      sessionKey: o.scene === "group" ? visibilitySessionKey : undefined,
      sessionItems: mutableSession,
      people: mutablePeople,
    })}`;
  let section = render();
  while (section.length > o.config.maxInjectChars) {
    const person = [...mutablePeople]
      .reverse()
      .find((candidate) => candidate.items.length > 0);
    if (person) person.items.pop();
    else if (mutableSession.length > 0) mutableSession.pop();
    else break;
    section = render();
  }
  if (
    mutableSession.length === 0 &&
    mutablePeople.every((person) => person.items.length === 0)
  )
    return undefined;

  return {
    section,
    sessionKey: o.scene === "group" ? visibilitySessionKey : undefined,
    sessionItems: mutableSession,
    people: mutablePeople.filter((person) => person.items.length > 0),
  };
}
