<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import { NButton, NResult, NSplit, useDialog, useMessage } from "naive-ui";
import type {
  MemoryOwnerEntry,
  ReplaceMemoryItem,
} from "../../api/contracts.js";
import { errorMessage, HttpError } from "../../api/http.js";
import { createMemoryApi } from "../../api/memory.js";
import { useMediaQuery } from "../../composables/useMediaQuery.js";
import MemoryEditorPane, {
  type EditableMemoryItem,
  type MemorySelection,
} from "./MemoryEditorPane.vue";
import MemoryListPane from "./MemoryListPane.vue";

const api = createMemoryApi();
const message = useMessage();
const dialog = useDialog();
const compact = useMediaQuery("(max-width: 1023px)");
const subtab = ref<"person" | "session">("person");
const people = shallowRef<MemoryOwnerEntry[]>([]);
const sessions = shallowRef<MemoryOwnerEntry[]>([]);
const query = ref("");
const listLoading = ref(false);
const listError = shallowRef<unknown>(null);
const selection = shallowRef<MemorySelection | null>(null);
const draft = ref<EditableMemoryItem[] | null>(null);
const original = ref("[]");
const editorLoading = ref(false);
const saving = ref(false);
const editorError = ref<string | null>(null);
const revision = ref(0);
let nextLocalId = -1;
let listController: AbortController | null = null;
let editorController: AbortController | null = null;

const list = computed(() =>
  subtab.value === "person" ? people.value : sessions.value,
);
const filtered = computed(() => {
  const needle = query.value.trim();
  return needle
    ? list.value.filter((entry) =>
        `${entry.ownerKey} ${entry.personId ?? ""} ${entry.peerId ?? ""}`.includes(
          needle,
        ),
      )
    : list.value;
});
const dirty = computed(
  () => JSON.stringify(draft.value ?? []) !== original.value,
);
const selectedToken = computed(() =>
  selection.value
    ? `${selection.value.ownerType}:${selection.value.ownerKey}`
    : null,
);
const fatalError = computed(
  () =>
    listError.value && people.value.length === 0 && sessions.value.length === 0,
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
    const [nextPeople, nextSessions] = await Promise.all([
      api.listOwners("person", controller.signal),
      api.listOwners("session", controller.signal),
    ]);
    if (controller.signal.aborted) return;
    people.value = nextPeople;
    sessions.value = nextSessions;
  } catch (error) {
    if (!controller.signal.aborted) listError.value = error;
  } finally {
    if (listController === controller) {
      listController = null;
      listLoading.value = false;
    }
  }
}

async function selectEntry(entry: MemoryOwnerEntry) {
  const next: MemorySelection = {
    ownerType: entry.ownerType,
    ownerKey: entry.ownerKey,
  };
  if (`${next.ownerType}:${next.ownerKey}` === selectedToken.value) return;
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
    const data = await api.owner(
      target.ownerType,
      target.ownerKey,
      controller.signal,
    );
    if (
      controller.signal.aborted ||
      `${target.ownerType}:${target.ownerKey}` !== selectedToken.value
    )
      return;
    const next = data.items.map((item) => ({
      localId: item.id,
      id: item.id,
      content: item.content,
      pinned: item.pinned,
      visibilitySessionKey: item.visibilitySessionKey,
    }));
    draft.value = next;
    revision.value = data.revision;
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
  const items: ReplaceMemoryItem[] = (draft.value ?? [])
    .filter((item) => item.content.trim())
    .map((item) => ({
      id: item.id,
      content: item.content.trim(),
      pinned: item.pinned,
      visibilitySessionKey: item.visibilitySessionKey,
    }));
  saving.value = true;
  editorError.value = null;
  try {
    await api.replaceOwner(
      selection.value.ownerType,
      selection.value.ownerKey,
      items,
      revision.value,
    );
    await loadEditor(selection.value);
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
    title: "删除整组记忆",
    content: "确定删除这个 owner 的全部记忆？此操作不可撤销。",
    positiveText: "删除",
    negativeText: "取消",
    onPositiveClick: async () => {
      saving.value = true;
      try {
        const result = await api.deleteOwner(target.ownerType, target.ownerKey);
        if (!result.deleted) throw new Error("记忆已经不存在");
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

async function changeSubtab(next: "person" | "session") {
  if (next === subtab.value || !(await requestLeave())) return;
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
        draft.value = JSON.parse(original.value) as EditableMemoryItem[];
        resolve(true);
      },
      onNegativeClick: () => resolve(false),
    });
  });
}

function addItem(): EditableMemoryItem {
  return {
    localId: nextLocalId--,
    content: "",
    pinned: true,
    visibilitySessionKey: "*",
  };
}

function beforeUnload(event: BeforeUnloadEvent) {
  if (!dirty.value) return;
  event.preventDefault();
  event.returnValue = "";
}

defineExpose({ requestLeave, addItem });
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
    <template #footer
      ><NButton type="primary" @click="reload">重试</NButton></template
    >
  </NResult>
  <template v-else-if="compact">
    <MemoryListPane
      v-if="!selection"
      :entries="filtered"
      :subtab="subtab"
      :people-count="people.length"
      :session-count="sessions.length"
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
        :session-count="sessions.length"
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
