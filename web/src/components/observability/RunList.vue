<script setup lang="ts">
import { computed } from "vue";
import {
  NButton,
  NCard,
  NCheckbox,
  NEllipsis,
  NEmpty,
  NFlex,
  NInput,
  NPopconfirm,
  NSpace,
  NTag,
  NText,
  NThing,
  NTime,
  NVirtualList,
} from "naive-ui";
import type { RunSummary } from "../../api/contracts.js";

const props = defineProps<{
  runs: RunSummary[];
  query: string;
  activeId: string | null;
  selected: Set<string>;
}>();

const emit = defineEmits<{
  "update:query": [value: string];
  open: [runId: string];
  toggle: [runId: string];
  delete: [runId: string];
  selectAll: [];
  clearSelection: [];
  deleteSelection: [];
}>();

const items = computed(() =>
  props.runs.map((run) => ({ key: run.runId, run })),
);
const selectionMode = computed(() => props.selected.size > 0);

function open(runId: string) {
  if (selectionMode.value) emit("toggle", runId);
  else emit("open", runId);
}

function sceneLabel(run: RunSummary) {
  return run.scene === "group"
    ? `群 ${run.peerId ?? "?"}`
    : run.scene === "friend"
      ? "私聊"
      : run.scene === "temp"
        ? "临时会话"
        : "未知场景";
}

function statusType(run: RunSummary) {
  if (run.endedAt == null) return "info";
  return run.ok ? "success" : "error";
}
</script>

<template>
  <NFlex vertical :wrap="false" class="fill">
    <NSpace vertical style="padding: 12px 12px 0">
      <NInput
        clearable
        placeholder="过滤：发言人 / 会话 / 内容"
        :value="query"
        @update:value="emit('update:query', $event)"
      />
      <NFlex v-if="selectionMode" align="center" justify="space-between">
        <NText>已选 {{ selected.size }} 条</NText>
        <NSpace>
          <NButton size="small" @click="emit('selectAll')">全选当前</NButton>
          <NButton size="small" @click="emit('clearSelection')">取消</NButton>
          <NButton size="small" type="error" @click="emit('deleteSelection')">
            删除
          </NButton>
        </NSpace>
      </NFlex>
    </NSpace>

    <NEmpty
      v-if="runs.length === 0"
      description="尚无运行，等待一条消息进入"
      style="margin: auto"
    />
    <NVirtualList
      v-else
      :items="items"
      :item-size="96"
      item-resizable
      style="flex: 1; min-height: 0"
    >
      <template #default="{ item }">
        <NCard
          size="small"
          hoverable
          :embedded="item.run.runId === activeId"
          :bordered="item.run.runId !== activeId"
          role="button"
          tabindex="0"
          style="height: 88px; margin: 4px 8px"
          content-style="padding: 8px 10px"
          @click="open(item.run.runId)"
          @keydown.enter="open(item.run.runId)"
        >
          <NThing>
            <template #avatar>
              <NCheckbox
                :checked="selected.has(item.run.runId)"
                @click.stop
                @update:checked="emit('toggle', item.run.runId)"
              />
            </template>
            <template #header>
              <NEllipsis style="max-width: 140px">
                {{ item.run.userName ?? "未知用户" }}
              </NEllipsis>
            </template>
            <template #header-extra>
              <NSpace :size="4" align="center">
                <NTag size="small" :type="statusType(item.run)">
                  {{
                    item.run.endedAt == null
                      ? "运行中"
                      : item.run.ok
                        ? "成功"
                        : "失败"
                  }}
                </NTag>
                <NPopconfirm @positive-click="emit('delete', item.run.runId)">
                  <template #trigger>
                    <NButton text type="error" size="tiny" @click.stop
                      >删除</NButton
                    >
                  </template>
                  删除这条运行记录？此操作不可撤销。
                </NPopconfirm>
              </NSpace>
            </template>
            <template #description>
              <NEllipsis :line-clamp="1">{{
                item.run.input || "（无输入）"
              }}</NEllipsis>
            </template>
            <NFlex justify="space-between" :wrap="false">
              <NText depth="3" style="font-size: 12px">
                {{ sceneLabel(item.run) }} · {{ item.run.eventCount }} 事件
              </NText>
              <NTime :time="item.run.startedAt" type="relative" />
            </NFlex>
          </NThing>
        </NCard>
      </template>
    </NVirtualList>
  </NFlex>
</template>
