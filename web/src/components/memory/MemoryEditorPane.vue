<script setup lang="ts">
import { computed } from "vue";
import {
  NAlert,
  NButton,
  NDatePicker,
  NDynamicInput,
  NEmpty,
  NFlex,
  NInput,
  NPageHeader,
  NScrollbar,
  NSpace,
  NSpin,
  NText,
} from "naive-ui";
import { todayUtc } from "../../domain/memory.js";

export interface EditableFact {
  id: number;
  text: string;
  date: string;
}

export interface MemorySelection {
  kind: "person" | "group";
  key: string;
  peerId?: number;
}

const props = defineProps<{
  selection: MemorySelection | null;
  draft: EditableFact[] | null;
  loading: boolean;
  saving: boolean;
  dirty: boolean;
  error: string | null;
  compact: boolean;
}>();

const emit = defineEmits<{
  "update:draft": [value: EditableFact[]];
  save: [];
  delete: [];
  back: [];
}>();

const model = computed({
  get: () => props.draft ?? [],
  set: (value: EditableFact[]) => emit("update:draft", value),
});
const title = computed(() => {
  if (!props.selection) return "记忆编辑";
  return props.selection.kind === "group"
    ? `群 ${props.selection.peerId}`
    : props.selection.key.includes("_")
      ? `个人 ${props.selection.key}`
      : `个人（跨场景）${props.selection.key}`;
});

function createFact(): EditableFact {
  return { id: Date.now() + Math.random(), text: "", date: todayUtc() };
}

function patchRow(index: number, patch: Partial<EditableFact>) {
  emit(
    "update:draft",
    model.value.map((fact, current) =>
      current === index ? { ...fact, ...patch } : fact,
    ),
  );
}
</script>

<template>
  <NEmpty
    v-if="!selection"
    description="选择一条记忆开始编辑"
    style="margin: auto"
  />
  <NFlex v-else vertical :wrap="false" class="fill">
    <NPageHeader
      :show-back="compact"
      :title="title"
      style="padding: 12px 16px"
      @back="emit('back')"
    >
      <template #subtitle>{{ draft?.length ?? 0 }} 条事实</template>
      <template #extra>
        <NText v-if="dirty" type="warning">未保存</NText>
      </template>
    </NPageHeader>

    <NFlex v-if="loading" align="center" justify="center" style="flex: 1">
      <NSpin size="large" description="加载记忆…" />
    </NFlex>
    <NScrollbar v-else style="flex: 1; min-height: 0">
      <NSpace vertical size="large" style="padding: 0 16px 20px">
        <NAlert v-if="error" type="error" title="操作失败">{{ error }}</NAlert>
        <NDynamicInput
          v-model:value="model"
          key-field="id"
          :on-create="createFact"
          :disabled="saving"
          :show-sort-button="false"
        >
          <template #create-button-default>添加一条事实</template>
          <template #default="{ value, index }">
            <NFlex :wrap="false" align="center" style="width: 100%">
              <NDatePicker
                type="date"
                value-format="yyyy-MM-dd"
                :formatted-value="value.date"
                :clearable="false"
                style="width: 150px; flex: none"
                @update:formatted-value="
                  patchRow(index, { date: $event ?? todayUtc() })
                "
              />
              <NInput
                :value="value.text"
                placeholder="一条记忆事实…"
                @update:value="patchRow(index, { text: $event })"
              />
            </NFlex>
          </template>
        </NDynamicInput>
        <NEmpty
          v-if="draft?.length === 0"
          description="暂无事实，可从上方添加"
        />
      </NSpace>
    </NScrollbar>

    <NFlex
      v-if="!loading"
      justify="space-between"
      align="center"
      :wrap="false"
      style="padding: 12px 16px"
    >
      <NButton
        type="error"
        secondary
        :disabled="saving"
        @click="emit('delete')"
      >
        删除整条
      </NButton>
      <NButton
        type="primary"
        :loading="saving"
        :disabled="!dirty"
        @click="emit('save')"
      >
        保存
      </NButton>
    </NFlex>
  </NFlex>
</template>
