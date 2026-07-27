<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import {
  NButton,
  NEmpty,
  NFlex,
  NPageHeader,
  NResult,
  NSelect,
  NSpace,
  NSplit,
  NTag,
  useDialog,
  useMessage,
} from "naive-ui";
import { errorMessage } from "../../api/http.js";
import { useMediaQuery } from "../../composables/useMediaQuery.js";
import { buildNavNodes, type NavNode } from "../../domain/runs.js";
import { useDashboard } from "../../observability/context.js";
import type { DetailState } from "../../observability/store.js";
import RunDetail from "./RunDetail.vue";
import RunList from "./RunList.vue";
import RunNavigation from "./RunNavigation.vue";

const dashboard = useDashboard();
const message = useMessage();
const dialog = useDialog();
const compact = useMediaQuery("(max-width: 1023px)");
const query = ref("");
const manualRunId = ref<string | null>(null);
const selected = ref(new Set<string>());
const selectedNodeKey = ref("context");
const compactDetailOpen = ref(false);
const detail = shallowRef<DetailState>({
  status: "loading",
  run: null,
  error: null,
});
let unsubscribeDetail: (() => void) | null = null;

const runs = computed(() => dashboard.state.value.runs);
const filteredRuns = computed(() => {
  const needle = query.value.trim().toLowerCase();
  if (!needle) return runs.value;
  return runs.value.filter((run) =>
    `${run.userName ?? ""} ${run.peerId ?? ""} ${run.senderId ?? ""} ${run.input ?? ""}`
      .toLowerCase()
      .includes(needle),
  );
});
const liveRunId = computed(
  () => runs.value.find((run) => run.endedAt == null)?.runId ?? null,
);
const effectiveRunId = computed(() => {
  if (selected.value.size) return null;
  if (
    manualRunId.value &&
    runs.value.some((run) => run.runId === manualRunId.value)
  ) {
    return manualRunId.value;
  }
  return liveRunId.value;
});
const nodes = computed<NavNode[]>(() =>
  detail.value.status === "ready" ? buildNavNodes(detail.value.run) : [],
);
const currentNode = computed(
  () =>
    nodes.value.find((node) => node.key === selectedNodeKey.value) ??
    nodes.value[0] ??
    null,
);
const nodeOptions = computed(() =>
  nodes.value.map((node) => ({
    label: node.hint ? `${node.label} · ${node.hint}` : node.label,
    value: node.key,
  })),
);

watch(
  effectiveRunId,
  (runId) => {
    unsubscribeDetail?.();
    unsubscribeDetail = null;
    selectedNodeKey.value = "context";
    if (!runId) return;
    detail.value = { status: "loading", run: null, error: null };
    unsubscribeDetail = dashboard.store.subscribeDetail(runId, (state) => {
      detail.value = state;
    });
  },
  { immediate: true },
);

watch(runs, (next) => {
  if (
    manualRunId.value &&
    !next.some((run) => run.runId === manualRunId.value)
  ) {
    manualRunId.value = null;
    compactDetailOpen.value = false;
  }
  const valid = new Set(next.map((run) => run.runId));
  if ([...selected.value].some((id) => !valid.has(id))) {
    selected.value = new Set([...selected.value].filter((id) => valid.has(id)));
  }
});

watch(nodes, (next) => {
  if (!next.some((node) => node.key === selectedNodeKey.value)) {
    selectedNodeKey.value = next[0]?.key ?? "context";
  }
});

onBeforeUnmount(() => unsubscribeDetail?.());

function openRun(runId: string) {
  manualRunId.value = runId;
  compactDetailOpen.value = true;
}

function toggleSelection(runId: string) {
  const next = new Set(selected.value);
  if (next.has(runId)) next.delete(runId);
  else next.add(runId);
  selected.value = next;
}

async function deleteRun(runId: string) {
  try {
    const deleted = await dashboard.store.deleteRun(runId);
    if (!deleted) message.warning("运行记录已经不存在");
  } catch (error) {
    message.error(`删除失败：${errorMessage(error)}`);
  }
}

function deleteSelection() {
  const runIds = [...selected.value];
  if (!runIds.length) return;
  dialog.warning({
    title: "删除运行记录",
    content: `确定删除选中的 ${runIds.length} 条运行记录？此操作不可撤销。`,
    positiveText: "删除",
    negativeText: "取消",
    onPositiveClick: async () => {
      try {
        const count = await dashboard.store.deleteRuns(runIds);
        selected.value = new Set();
        message.success(`已删除 ${count} 条运行记录`);
      } catch (error) {
        message.error(`批量删除失败：${errorMessage(error)}`);
      }
    },
  });
}
</script>

<template>
  <NResult
    v-if="dashboard.state.value.connection === 'error' && runs.length === 0"
    status="error"
    title="无法连接观测接口"
    :description="dashboard.state.value.error ?? undefined"
    style="margin: auto"
  >
    <template #footer>
      <NButton type="primary" @click="dashboard.store.retry()">重试</NButton>
    </template>
  </NResult>

  <template v-else-if="compact">
    <RunList
      v-if="!compactDetailOpen || !manualRunId"
      :runs="filteredRuns"
      :query="query"
      :active-id="manualRunId"
      :selected="selected"
      @update:query="query = $event"
      @open="openRun"
      @toggle="toggleSelection"
      @delete="deleteRun"
      @select-all="selected = new Set(filteredRuns.map((run) => run.runId))"
      @clear-selection="selected = new Set()"
      @delete-selection="deleteSelection"
    />
    <NFlex v-else vertical :wrap="false" class="fill">
      <NPageHeader style="padding: 10px 12px" @back="compactDetailOpen = false">
        <template #title>运行详情</template>
        <template #extra>
          <NTag v-if="detail.status === 'ready'">
            {{ detail.run.userName ?? "未知用户" }}
          </NTag>
        </template>
      </NPageHeader>
      <NSpace style="padding: 0 12px 10px">
        <NSelect
          :value="selectedNodeKey"
          :options="nodeOptions"
          style="min-width: 260px; max-width: calc(100vw - 24px)"
          @update:value="selectedNodeKey = $event"
        />
      </NSpace>
      <RunDetail
        :detail="detail"
        :node="currentNode"
        style="flex: 1; min-height: 0"
      />
    </NFlex>
  </template>

  <NSplit
    v-else
    direction="horizontal"
    default-size="320px"
    min="260px"
    max="480px"
    class="fill"
  >
    <template #1>
      <RunList
        :runs="filteredRuns"
        :query="query"
        :active-id="effectiveRunId"
        :selected="selected"
        @update:query="query = $event"
        @open="openRun"
        @toggle="toggleSelection"
        @delete="deleteRun"
        @select-all="selected = new Set(filteredRuns.map((run) => run.runId))"
        @clear-selection="selected = new Set()"
        @delete-selection="deleteSelection"
      />
    </template>
    <template #2>
      <NSplit
        direction="horizontal"
        default-size="300px"
        min="240px"
        max="440px"
        class="fill"
      >
        <template #1>
          <RunNavigation
            v-if="detail.status === 'ready'"
            :run="detail.run"
            :nodes="nodes"
            :selected-key="selectedNodeKey"
            @select="selectedNodeKey = $event"
          />
          <NEmpty
            v-else
            description="选择一条运行查看导航"
            style="margin: auto"
          />
        </template>
        <template #2>
          <RunDetail
            v-if="effectiveRunId"
            :detail="detail"
            :node="currentNode"
          />
          <NEmpty
            v-else
            :description="selected.size ? '批量选择中' : '选择一条运行查看详情'"
            style="margin: auto"
          />
        </template>
      </NSplit>
    </template>
  </NSplit>
</template>
