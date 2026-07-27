<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import { NButton, NResult, NSplit, useDialog, useMessage } from "naive-ui";
import type { MemoryFact, ReflectionEntry } from "../../api/contracts.js";
import { errorMessage, HttpError } from "../../api/http.js";
import { createMemoryApi } from "../../api/memory.js";
import { useMediaQuery } from "../../composables/useMediaQuery.js";
import { dateToTimestamp, timestampToDate } from "../../domain/memory.js";
import MemoryEditorPane, {
  type EditableFact,
  type MemorySelection,
} from "./MemoryEditorPane.vue";
import MemoryListPane from "./MemoryListPane.vue";

const api = createMemoryApi();
const message = useMessage();
const dialog = useDialog();
const compact = useMediaQuery("(max-width: 1023px)");
const subtab = ref<"person" | "group">("person");
const people = shallowRef<ReflectionEntry[]>([]);
const groups = shallowRef<ReflectionEntry[]>([]);
const query = ref("");
const listLoading = ref(false);
const listError = shallowRef<unknown>(null);
const selection = shallowRef<MemorySelection | null>(null);
const draft = ref<EditableFact[] | null>(null);
const original = ref("[]");
const editorLoading = ref(false);
const saving = ref(false);
const editorError = ref<string | null>(null);
let nextFactId = 1;
let listController: AbortController | null = null;
let editorController: AbortController | null = null;

const list = computed(() =>
  subtab.value === "person" ? people.value : groups.value,
);
const filtered = computed(() => {
  const needle = query.value.trim();
  if (!needle) return list.value;
  return list.value.filter((entry) =>
    `${entry.key} ${entry.senderId ?? ""} ${entry.peerId ?? ""}`.includes(
      needle,
    ),
  );
});
const dirty = computed(
  () => JSON.stringify(draft.value ?? []) !== original.value,
);
const selectedToken = computed(() =>
  selection.value
    ? selection.value.kind === "group"
      ? `group:${selection.value.peerId}`
      : `person:${selection.value.key}`
    : null,
);
const fatalError = computed(
  () =>
    listError.value && people.value.length === 0 && groups.value.length === 0,
);

onMounted(() => {
  void reload();
  window.addEventListener("beforeunload", beforeUnload);
});
onBeforeUnmount(() => {
  listController?.abort();
  editorController?.abort();
  window.removeEventListener("beforeunload", beforeUnload);
});

async function reload() {
  listController?.abort();
  const controller = new AbortController();
  listController = controller;
  listLoading.value = true;
  listError.value = null;
  try {
    const [nextPeople, nextGroups] = await Promise.all([
      api.listReflections(controller.signal),
      api.listGroups(controller.signal),
    ]);
    if (controller.signal.aborted) return;
    people.value = nextPeople;
    groups.value = nextGroups;
  } catch (error) {
    if (!controller.signal.aborted) listError.value = error;
  } finally {
    if (listController === controller) {
      listController = null;
      listLoading.value = false;
    }
  }
}

async function selectEntry(entry: ReflectionEntry) {
  const next: MemorySelection =
    entry.kind === "group"
      ? { kind: "group", key: entry.key, peerId: entry.peerId }
      : { kind: "person", key: entry.key };
  if (token(next) === selectedToken.value) return;
  if (!(await requestLeave())) return;
  selection.value = next;
  await loadEditor(next);
}

async function loadEditor(target: MemorySelection) {
  editorController?.abort();
  const controller = new AbortController();
  editorController = controller;
  editorLoading.value = true;
  editorError.value = null;
  draft.value = null;
  original.value = "[]";
  try {
    const data =
      target.kind === "group"
        ? await api.group(target.peerId!, controller.signal)
        : await api.reflection(target.key, controller.signal);
    if (controller.signal.aborted || token(target) !== selectedToken.value)
      return;
    const next = data.facts.map(toEditable);
    draft.value = next;
    original.value = JSON.stringify(next);
  } catch (error) {
    if (!controller.signal.aborted) editorError.value = errorMessage(error);
  } finally {
    if (editorController === controller) {
      editorController = null;
      editorLoading.value = false;
    }
  }
}

async function save() {
  if (!selection.value) return;
  const facts: MemoryFact[] = (draft.value ?? [])
    .filter((fact) => fact.text.trim())
    .map((fact) => ({
      text: fact.text.trim(),
      ts: dateToTimestamp(fact.date),
    }));
  if (facts.some((fact) => !Number.isFinite(fact.ts))) {
    editorError.value = "存在无效日期";
    return;
  }
  saving.value = true;
  editorError.value = null;
  try {
    const result =
      selection.value.kind === "group"
        ? await api.updateGroup(selection.value.peerId!, facts)
        : await api.updateReflection(selection.value.key, facts);
    if (!result.ok) throw new Error("条目可能已被删除");
    const next = facts.map(toEditable);
    draft.value = next;
    original.value = JSON.stringify(next);
    await reload();
    message.success("记忆已保存");
  } catch (error) {
    editorError.value = errorMessage(error);
  } finally {
    saving.value = false;
  }
}

function deleteSelection() {
  if (!selection.value) return;
  const target = selection.value;
  dialog.warning({
    title: "删除整条记忆",
    content: "确定删除这条记忆？此操作不可撤销。",
    positiveText: "删除",
    negativeText: "取消",
    onPositiveClick: async () => {
      saving.value = true;
      try {
        const result =
          target.kind === "group"
            ? await api.deleteGroup(target.peerId!)
            : await api.deleteReflection(target.key);
        if (!result.deleted) throw new Error("条目已经不存在");
        selection.value = null;
        draft.value = null;
        original.value = "[]";
        await reload();
        message.success("记忆已删除");
      } catch (error) {
        editorError.value = errorMessage(error);
      } finally {
        saving.value = false;
      }
    },
  });
}

async function changeSubtab(next: "person" | "group") {
  if (next === subtab.value) return;
  if (!(await requestLeave())) return;
  subtab.value = next;
  selection.value = null;
  draft.value = null;
  original.value = "[]";
}

async function back() {
  if (!(await requestLeave())) return;
  selection.value = null;
  draft.value = null;
  original.value = "[]";
}

function requestLeave(): Promise<boolean> {
  if (!dirty.value) return Promise.resolve(true);
  return new Promise((resolve) => {
    dialog.warning({
      title: "放弃未保存的修改？",
      content: "当前记忆已经修改，离开后更改将丢失。",
      positiveText: "放弃修改",
      negativeText: "继续编辑",
      closable: false,
      maskClosable: false,
      onPositiveClick: () => {
        draft.value = JSON.parse(original.value) as EditableFact[];
        resolve(true);
      },
      onNegativeClick: () => resolve(false),
    });
  });
}

function beforeUnload(event: BeforeUnloadEvent) {
  if (!dirty.value) return;
  event.preventDefault();
  event.returnValue = "";
}

function toEditable(fact: MemoryFact): EditableFact {
  return {
    id: nextFactId++,
    text: fact.text,
    date: timestampToDate(fact.ts),
  };
}

function token(target: MemorySelection) {
  return target.kind === "group"
    ? `group:${target.peerId}`
    : `person:${target.key}`;
}

defineExpose({ requestLeave });
</script>

<template>
  <NResult
    v-if="fatalError"
    :status="
      listError instanceof HttpError && listError.status === 503
        ? 'warning'
        : 'error'
    "
    :title="
      listError instanceof HttpError && listError.status === 503
        ? '记忆系统未启用'
        : '记忆接口加载失败'
    "
    :description="errorMessage(listError)"
    style="margin: auto"
  >
    <template #footer>
      <NButton type="primary" @click="reload">重试</NButton>
    </template>
  </NResult>

  <template v-else-if="compact">
    <MemoryListPane
      v-if="!selection"
      :entries="filtered"
      :subtab="subtab"
      :people-count="people.length"
      :group-count="groups.length"
      :query="query"
      :loading="listLoading"
      :selected-token="selectedToken"
      @update:query="query = $event"
      @change-subtab="changeSubtab"
      @select="selectEntry"
      @refresh="reload"
    />
    <MemoryEditorPane
      v-else
      :selection="selection"
      :draft="draft"
      :loading="editorLoading"
      :saving="saving"
      :dirty="dirty"
      :error="editorError"
      compact
      @update:draft="draft = $event"
      @save="save"
      @delete="deleteSelection"
      @back="back"
    />
  </template>

  <NSplit
    v-else
    direction="horizontal"
    default-size="340px"
    min="280px"
    max="500px"
    class="fill"
  >
    <template #1>
      <MemoryListPane
        :entries="filtered"
        :subtab="subtab"
        :people-count="people.length"
        :group-count="groups.length"
        :query="query"
        :loading="listLoading"
        :selected-token="selectedToken"
        @update:query="query = $event"
        @change-subtab="changeSubtab"
        @select="selectEntry"
        @refresh="reload"
      />
    </template>
    <template #2>
      <MemoryEditorPane
        :selection="selection"
        :draft="draft"
        :loading="editorLoading"
        :saving="saving"
        :dirty="dirty"
        :error="editorError"
        :compact="false"
        @update:draft="draft = $event"
        @save="save"
        @delete="deleteSelection"
        @back="back"
      />
    </template>
  </NSplit>
</template>
