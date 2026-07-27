<script setup lang="ts">
import { computed } from "vue";
import {
  NButton,
  NCard,
  NEllipsis,
  NEmpty,
  NFlex,
  NInput,
  NSpin,
  NTab,
  NTabs,
  NTag,
  NText,
  NThing,
  NTime,
  NVirtualList,
} from "naive-ui";
import type { ReflectionEntry } from "../../api/contracts.js";

const props = defineProps<{
  entries: ReflectionEntry[];
  subtab: "person" | "group";
  peopleCount: number;
  groupCount: number;
  query: string;
  loading: boolean;
  selectedToken: string | null;
}>();

const emit = defineEmits<{
  "update:query": [value: string];
  changeSubtab: [value: "person" | "group"];
  select: [entry: ReflectionEntry];
  refresh: [];
}>();

const items = computed(() =>
  props.entries.map((entry) => ({ key: token(entry), entry })),
);

function token(entry: ReflectionEntry) {
  return entry.kind === "group"
    ? `group:${entry.peerId}`
    : `person:${entry.key}`;
}

function sceneLabel(entry: ReflectionEntry) {
  if (entry.kind === "group") return `群 ${entry.peerId}`;
  if (entry.scope === "global") return `跨场景 ${entry.senderId}`;
  if (entry.scene === "friend") return `私聊 ${entry.peerId}`;
  return `群 ${entry.peerId} · ${entry.senderId}`;
}
</script>

<template>
  <NFlex vertical :wrap="false" class="fill">
    <NFlex align="center" :wrap="false" style="padding: 12px 12px 0">
      <NTabs
        type="segment"
        size="small"
        :value="subtab"
        style="flex: 1"
        @update:value="
          emit('changeSubtab', String($event) as 'person' | 'group')
        "
      >
        <NTab name="person">个人（{{ peopleCount }}）</NTab>
        <NTab name="group">群聊（{{ groupCount }}）</NTab>
      </NTabs>
      <NButton quaternary :loading="loading" @click="emit('refresh')"
        >刷新</NButton
      >
    </NFlex>
    <NInput
      clearable
      placeholder="过滤 QQ / 群号 / 存储键"
      :value="query"
      style="margin: 12px; width: calc(100% - 24px)"
      @update:value="emit('update:query', $event)"
    />

    <NSpin v-if="loading && entries.length === 0" style="margin: auto" />
    <NEmpty
      v-else-if="entries.length === 0"
      description="没有匹配的记忆"
      style="margin: auto"
    />
    <NVirtualList
      v-else
      :items="items"
      :item-size="82"
      item-resizable
      style="flex: 1; min-height: 0"
    >
      <template #default="{ item }">
        <NCard
          size="small"
          hoverable
          :embedded="item.key === selectedToken"
          :bordered="item.key !== selectedToken"
          role="button"
          tabindex="0"
          style="height: 74px; margin: 4px 8px"
          content-style="padding: 8px 10px"
          @click="emit('select', item.entry)"
          @keydown.enter="emit('select', item.entry)"
        >
          <NThing>
            <template #header>
              <NEllipsis style="max-width: 210px">{{
                sceneLabel(item.entry)
              }}</NEllipsis>
            </template>
            <template #header-extra>
              <NTag size="small">{{ item.entry.factCount }} 条</NTag>
            </template>
            <NFlex justify="space-between" :wrap="false">
              <NEllipsis style="max-width: 190px">
                <NText code>{{ item.entry.key }}</NText>
              </NEllipsis>
              <NTime :time="item.entry.updatedAt" type="relative" />
            </NFlex>
          </NThing>
        </NCard>
      </template>
    </NVirtualList>
  </NFlex>
</template>
