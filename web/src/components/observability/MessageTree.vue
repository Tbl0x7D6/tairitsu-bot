<script setup lang="ts">
import {
  NCard,
  NCode,
  NFlex,
  NList,
  NListItem,
  NSpace,
  NTag,
  NText,
} from "naive-ui";
import type {
  PromptPart,
  SerializedPromptMessage,
} from "../../api/contracts.js";
import JsonCode from "../common/JsonCode.vue";

defineProps<{ messages: SerializedPromptMessage[] }>();

function roleType(role: SerializedPromptMessage["role"]) {
  return role === "system"
    ? "warning"
    : role === "user"
      ? "info"
      : role === "assistant"
        ? "success"
        : "default";
}

function partTitle(part: PromptPart): string {
  if (part.type === "tool-call") return `工具调用 · ${part.toolName}`;
  if (part.type === "tool-result") return `工具结果 · ${part.toolName}`;
  if (part.type === "file") return `文件 · ${part.filename ?? part.mediaType}`;
  if (part.type === "reasoning") return "推理";
  if (part.type === "text") return "文本";
  return "未知内容";
}
</script>

<template>
  <NList bordered>
    <NListItem v-for="(message, messageIndex) in messages" :key="messageIndex">
      <NSpace vertical>
        <NTag :type="roleType(message.role)" size="small">
          {{ message.role }}
        </NTag>
        <NText v-if="typeof message.content === 'string'" class="pre-wrap">
          {{ message.content }}
        </NText>
        <NFlex v-else vertical>
          <NCard
            v-for="(part, partIndex) in message.content"
            :key="partIndex"
            size="small"
            embedded
            :title="partTitle(part)"
          >
            <NText
              v-if="part.type === 'text' || part.type === 'reasoning'"
              class="pre-wrap"
            >
              {{ part.text }}
            </NText>
            <JsonCode
              v-else-if="part.type === 'tool-call'"
              :value="part.input"
            />
            <JsonCode
              v-else-if="part.type === 'tool-result'"
              :value="part.output"
            />
            <NCode
              v-else-if="part.type === 'file'"
              :code="`${part.mediaType}${part.filename ? ` · ${part.filename}` : ''}`"
              word-wrap
            />
            <JsonCode v-else :value="part.raw" />
          </NCard>
        </NFlex>
      </NSpace>
    </NListItem>
  </NList>
</template>
