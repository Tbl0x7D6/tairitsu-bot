<script setup lang="ts">
import { computed, h } from "vue";
import {
  NButton,
  NDescriptions,
  NDescriptionsItem,
  NEllipsis,
  NFlex,
  NMenu,
  NPageHeader,
  NScrollbar,
  NTag,
  NText,
  type MenuOption,
} from "naive-ui";
import type { ObsRun } from "../../api/contracts.js";
import type { NavNode } from "../../domain/runs.js";

const props = defineProps<{
  run: ObsRun;
  nodes: NavNode[];
  selectedKey: string;
}>();
const emit = defineEmits<{ select: [key: string] }>();

const options = computed<MenuOption[]>(() =>
  props.nodes.map((node) => ({
    key: node.key,
    label: () =>
      h(
        NFlex,
        { vertical: true, size: 2, wrap: false },
        {
          default: () => [
            h(NText, null, { default: () => node.label }),
            node.hint
              ? h(
                  NEllipsis,
                  { style: "max-width: 220px" },
                  { default: () => node.hint },
                )
              : null,
          ],
        },
      ),
  })),
);

const status = computed(() =>
  props.run.endedAt == null
    ? { label: "运行中", type: "info" as const }
    : props.run.ok
      ? { label: "成功", type: "success" as const }
      : { label: "失败", type: "error" as const },
);

async function copyTrace() {
  await navigator.clipboard.writeText(props.run.runId);
}
</script>

<template>
  <NFlex vertical :wrap="false" class="fill">
    <NPageHeader style="padding: 12px" :title="run.userName ?? '未知用户'">
      <template #extra>
        <NTag :type="status.type">{{ status.label }}</NTag>
      </template>
      <NDescriptions :column="1" size="small" label-placement="left">
        <NDescriptionsItem label="场景">
          {{ run.scene ?? "未知" }} · {{ run.peerId ?? "?" }}
        </NDescriptionsItem>
        <NDescriptionsItem label="开始">
          {{ new Date(run.startedAt).toLocaleString() }}
        </NDescriptionsItem>
        <NDescriptionsItem label="Trace">
          <NButton text type="primary" @click="copyTrace">
            <NEllipsis style="max-width: 190px">{{ run.runId }}</NEllipsis>
          </NButton>
        </NDescriptionsItem>
      </NDescriptions>
    </NPageHeader>
    <NScrollbar style="flex: 1; min-height: 0">
      <NMenu
        :value="selectedKey"
        :options="options"
        @update:value="emit('select', String($event))"
      />
    </NScrollbar>
  </NFlex>
</template>
