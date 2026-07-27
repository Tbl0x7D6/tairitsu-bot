<script setup lang="ts">
import { computed, ref } from "vue";
import {
  NFlex,
  NElement,
  NLayout,
  NLayoutContent,
  NLayoutHeader,
  NTab,
  NTabs,
  NTag,
  NText,
} from "naive-ui";
import { useMediaQuery } from "../composables/useMediaQuery.js";
import { provideDashboard } from "../observability/context.js";
import MemoryPage from "./memory/MemoryPage.vue";
import ObservabilityPage from "./observability/ObservabilityPage.vue";

const dashboard = provideDashboard();

const compact = useMediaQuery("(max-width: 1023px)");
const activeTab = ref<"observability" | "memory">("observability");
const memoryOpened = ref(false);
const memoryPage = ref<InstanceType<typeof MemoryPage> | null>(null);

const connectionMeta = computed(() => {
  const connection = dashboard.state.value.connection;
  return connection === "connected"
    ? { type: "success" as const, label: "已连接" }
    : connection === "reconnecting"
      ? { type: "warning" as const, label: "重连中" }
      : connection === "error"
        ? { type: "error" as const, label: "连接失败" }
        : { type: "info" as const, label: "连接中" };
});

async function changeTab(value: string | number) {
  const next = String(value) as "observability" | "memory";
  if (next === activeTab.value) return;
  if (activeTab.value === "memory" && memoryPage.value) {
    const canLeave = await memoryPage.value.requestLeave();
    if (!canLeave) return;
  }
  activeTab.value = next;
  if (next === "memory") memoryOpened.value = true;
}
</script>

<template>
  <NLayout position="absolute">
    <NLayoutHeader bordered style="height: 56px; padding: 0 16px">
      <NFlex
        align="center"
        justify="space-between"
        :wrap="false"
        style="height: 100%"
      >
        <NText v-if="!compact" strong>tairitsu-bot</NText>
        <NTabs
          type="segment"
          size="small"
          :value="activeTab"
          style="width: 220px"
          @update:value="changeTab"
        >
          <NTab name="observability">观测台</NTab>
          <NTab name="memory">记忆</NTab>
        </NTabs>
        <NTag :type="connectionMeta.type" size="small">
          {{ connectionMeta.label }}
        </NTag>
      </NFlex>
    </NLayoutHeader>
    <NLayoutContent position="absolute" style="top: 56px">
      <NElement
        v-show="activeTab === 'observability'"
        tag="section"
        class="fill"
      >
        <ObservabilityPage />
      </NElement>
      <NElement
        v-if="memoryOpened"
        v-show="activeTab === 'memory'"
        tag="section"
        class="fill"
      >
        <MemoryPage ref="memoryPage" />
      </NElement>
    </NLayoutContent>
  </NLayout>
</template>
