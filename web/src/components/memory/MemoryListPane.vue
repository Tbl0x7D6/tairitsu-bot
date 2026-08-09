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
import type { MemoryOwnerEntry } from "../../api/contracts.js";
const props = defineProps<{
  entries: MemoryOwnerEntry[];
  subtab: "person" | "session";
  peopleCount: number;
  sessionCount: number;
  query: string;
  loading: boolean;
  selectedToken: string | null;
}>();
const emit = defineEmits<{
  "update:query": [value: string];
  changeSubtab: [value: "person" | "session"];
  select: [entry: MemoryOwnerEntry];
  refresh: [];
}>();
const items = computed(() =>
  props.entries.map((entry) => ({
    key: `${entry.ownerType}:${entry.ownerKey}`,
    entry,
  })),
);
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
          emit('changeSubtab', String($event) as 'person' | 'session')
        "
      >
        <NTab name="person">个人（{{ peopleCount }}）</NTab>
        <NTab name="session">群聊（{{ sessionCount }}）</NTab>
      </NTabs>
      <NButton quaternary :loading="loading" @click="emit('refresh')"
        >刷新</NButton
      >
    </NFlex>
    <NInput
      clearable
      placeholder="过滤 QQ / 群号 / owner key"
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
            <template #header
              ><NEllipsis style="max-width: 210px">{{
                item.entry.ownerType === "person"
                  ? `个人 ${item.entry.personId}`
                  : `群 ${item.entry.peerId}`
              }}</NEllipsis></template
            >
            <template #header-extra
              ><NTag size="small">{{ item.entry.itemCount }} 条</NTag></template
            >
            <NFlex justify="space-between" :wrap="false">
              <NEllipsis style="max-width: 190px"
                ><NText code>{{ item.entry.ownerKey }}</NText></NEllipsis
              >
              <NTime :time="item.entry.updatedAt" type="relative" />
            </NFlex>
          </NThing>
        </NCard>
      </template>
    </NVirtualList>
  </NFlex>
</template>
