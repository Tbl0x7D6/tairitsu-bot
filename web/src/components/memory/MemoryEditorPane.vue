<script setup lang="ts">
import { computed } from "vue";
import {
  NAlert,
  NButton,
  NCheckbox,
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

export interface EditableMemoryItem {
  localId: number;
  id?: number;
  content: string;
  pinned: boolean;
  visibilitySessionKey: string;
}

export interface MemorySelection {
  ownerType: "person" | "session";
  ownerKey: string;
}

const props = defineProps<{
  selection: MemorySelection | null;
  draft: EditableMemoryItem[] | null;
  loading: boolean;
  saving: boolean;
  dirty: boolean;
  error: string | null;
  compact: boolean;
}>();
const emit = defineEmits<{
  "update:draft": [value: EditableMemoryItem[]];
  save: [];
  delete: [];
  back: [];
}>();
const model = computed({
  get: () => props.draft ?? [],
  set: (value: EditableMemoryItem[]) => emit("update:draft", value),
});
const title = computed(() =>
  props.selection
    ? `${props.selection.ownerType === "person" ? "个人" : "群聊"} ${props.selection.ownerKey}`
    : "记忆编辑",
);
function createItem(): EditableMemoryItem {
  return {
    localId: -Date.now() - Math.random(),
    content: "",
    pinned: true,
    visibilitySessionKey: "*",
  };
}
function patchRow(index: number, patch: Partial<EditableMemoryItem>) {
  emit(
    "update:draft",
    model.value.map((item, current) =>
      current === index ? { ...item, ...patch } : item,
    ),
  );
}
</script>

<template>
  <NEmpty
    v-if="!selection"
    description="选择一组记忆开始编辑"
    style="margin: auto"
  />
  <NFlex v-else vertical :wrap="false" class="fill">
    <NPageHeader
      :show-back="compact"
      :title="title"
      style="padding: 12px 16px"
      @back="emit('back')"
    >
      <template #subtitle>{{ draft?.length ?? 0 }} 条记忆</template>
      <template #extra
        ><NText v-if="dirty" type="warning">未保存</NText></template
      >
    </NPageHeader>
    <NFlex v-if="loading" align="center" justify="center" style="flex: 1">
      <NSpin size="large" description="加载记忆…" />
    </NFlex>
    <NScrollbar v-else style="flex: 1; min-height: 0">
      <NSpace vertical size="large" style="padding: 0 16px 20px">
        <NAlert v-if="error" type="error" title="操作失败">{{ error }}</NAlert>
        <NDynamicInput
          v-model:value="model"
          key-field="localId"
          :on-create="createItem"
          :disabled="saving"
          :show-sort-button="false"
        >
          <template #create-button-default>添加一条记忆</template>
          <template #default="{ value, index }">
            <NFlex :wrap="false" align="center" style="width: 100%">
              <NInput
                :value="value.content"
                placeholder="一条记忆…"
                @update:value="patchRow(index, { content: $event })"
              />
              <NCheckbox
                :checked="value.pinned"
                @update:checked="patchRow(index, { pinned: $event })"
                >固定</NCheckbox
              >
            </NFlex>
          </template>
        </NDynamicInput>
        <NEmpty
          v-if="draft?.length === 0"
          description="暂无记忆，可从上方添加"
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
      <NButton type="error" secondary :disabled="saving" @click="emit('delete')"
        >删除整组</NButton
      >
      <NButton
        type="primary"
        :loading="saving"
        :disabled="!dirty"
        @click="emit('save')"
        >保存</NButton
      >
    </NFlex>
  </NFlex>
</template>
