<script setup lang="ts">
import { computed, h, ref } from "vue";
import {
  NAlert,
  NButton,
  NCard,
  NCode,
  NCollapse,
  NCollapseItem,
  NDataTable,
  NDescriptions,
  NDescriptionsItem,
  NEmpty,
  NFlex,
  NList,
  NListItem,
  NPageHeader,
  NResult,
  NScrollbar,
  NSpace,
  NSpin,
  NTag,
  NText,
  NTime,
  type DataTableColumns,
} from "naive-ui";
import type { MemoryFact, ObsEvent } from "../../api/contracts.js";
import {
  buildForward,
  buildMemory,
  buildReplies,
  buildSteps,
  buildTonePass,
  eventSummary,
  totalUsage,
  type NavNode,
} from "../../domain/runs.js";
import type { DetailState } from "../../observability/store.js";
import JsonCode from "../common/JsonCode.vue";
import MessageTree from "./MessageTree.vue";

const props = defineProps<{
  detail: DetailState;
  node: NavNode | null;
}>();

const showRawMemory = ref(false);
const showDraft = ref(false);
const run = computed(() =>
  props.detail.status === "ready" ? props.detail.run : null,
);
const steps = computed(() => (run.value ? buildSteps(run.value.events) : []));
const usage = computed(() => totalUsage(steps.value));
const memory = computed(() =>
  run.value ? buildMemory(run.value.events) : null,
);
const tone = computed(() =>
  run.value ? buildTonePass(run.value.events) : null,
);
const replies = computed(() =>
  run.value ? buildReplies(run.value.events) : [],
);
const forward = computed(() =>
  run.value ? buildForward(run.value.events) : null,
);

const eventColumns: DataTableColumns<ObsEvent> = [
  {
    type: "expand",
    width: 48,
    renderExpand: (row) => h(JsonCode, { value: row }),
  },
  { title: "Seq", key: "seq", width: 94 },
  {
    title: "类型",
    key: "type",
    width: 150,
    render: (row) => h(NTag, { size: "small" }, { default: () => row.type }),
  },
  {
    title: "摘要",
    key: "summary",
    width: 320,
    render: (row) => eventSummary(row),
  },
  {
    title: "时间",
    key: "ts",
    width: 180,
    render: (row) =>
      h(NTime, { time: row.ts, format: "yyyy-MM-dd HH:mm:ss.SSS" }),
  },
];

function ymd(timestamp: number) {
  return new Date(timestamp).toISOString().slice(0, 10);
}

function factsPresent(facts: MemoryFact[] | undefined) {
  return Boolean(facts?.length);
}
</script>

<template>
  <NFlex
    v-if="detail.status === 'loading'"
    align="center"
    justify="center"
    class="fill"
  >
    <NSpin size="large" description="加载运行详情…" />
  </NFlex>
  <NResult
    v-else-if="detail.status === 'error'"
    status="error"
    title="运行详情加载失败"
    :description="detail.error"
    style="margin: auto"
  />
  <NEmpty
    v-else-if="!node || !run"
    description="该运行没有可显示的内容"
    style="margin: auto"
  />
  <NFlex v-else vertical :wrap="false" class="fill">
    <NPageHeader style="padding: 12px" :title="node.label">
      <template #extra>
        <NSpace>
          <NTag>{{ run.events.length }} 事件</NTag>
          <NTag type="info">
            {{ usage.inputTokens }} / {{ usage.outputTokens }} tokens
          </NTag>
        </NSpace>
      </template>
    </NPageHeader>

    <NScrollbar style="flex: 1; min-height: 0">
      <NSpace vertical size="large" style="padding: 0 16px 20px">
        <template v-if="node.kind === 'context'">
          <NCard title="触发消息" size="small">
            <NText class="pre-wrap">{{ run.input || "（无）" }}</NText>
          </NCard>

          <NCollapse v-if="run.prompt">
            <NCollapseItem title="组装后的用户 Prompt" name="prompt">
              <NCode :code="run.prompt" word-wrap />
            </NCollapseItem>
          </NCollapse>

          <NCard title="记忆注入" size="small">
            <NEmpty v-if="!memory" description="本次未注入记忆" />
            <NSpace v-else vertical>
              <NDescriptions :column="2" bordered size="small">
                <NDescriptionsItem label="用户">{{
                  memory.senderName
                }}</NDescriptionsItem>
                <NDescriptionsItem label="个人事实">{{
                  memory.facts.length
                }}</NDescriptionsItem>
                <NDescriptionsItem label="个人观察">{{
                  memory.observations.length
                }}</NDescriptionsItem>
                <NDescriptionsItem label="群事实">{{
                  memory.groupFacts?.length ?? 0
                }}</NDescriptionsItem>
              </NDescriptions>

              <NList v-if="factsPresent(memory.facts)" bordered>
                <template #header>个人事实</template>
                <NListItem v-for="(fact, index) in memory.facts" :key="index">
                  <NText depth="3">{{ ymd(fact.ts) }}</NText>
                  <NText class="pre-wrap"> {{ fact.text }}</NText>
                </NListItem>
              </NList>
              <NList v-if="memory.observations.length" bordered>
                <template #header>尚未反思的个人观察</template>
                <NListItem
                  v-for="(item, index) in memory.observations"
                  :key="index"
                >
                  <NText depth="3">{{ ymd(item.ts) }}</NText>
                  <NText class="pre-wrap"> {{ item.summary }}</NText>
                </NListItem>
              </NList>
              <NList v-if="factsPresent(memory.groupFacts)" bordered>
                <template #header>群画像事实</template>
                <NListItem
                  v-for="(fact, index) in memory.groupFacts"
                  :key="index"
                >
                  <NText depth="3">{{ ymd(fact.ts) }}</NText>
                  <NText class="pre-wrap"> {{ fact.text }}</NText>
                </NListItem>
              </NList>
              <NList v-if="memory.groupObservations?.length" bordered>
                <template #header>尚未反思的群观察</template>
                <NListItem
                  v-for="(item, index) in memory.groupObservations"
                  :key="index"
                >
                  <NText depth="3">{{ ymd(item.ts) }}</NText>
                  <NText class="pre-wrap"> {{ item.summary }}</NText>
                </NListItem>
              </NList>
              <NButton
                text
                type="primary"
                @click="showRawMemory = !showRawMemory"
              >
                {{ showRawMemory ? "隐藏原始注入文本" : "查看原始注入文本" }}
              </NButton>
              <NCode v-if="showRawMemory" :code="memory.section" word-wrap />
            </NSpace>
          </NCard>
        </template>

        <template v-else-if="node.kind === 'step'">
          <NDescriptions bordered :column="3" size="small">
            <NDescriptionsItem label="Step">{{
              node.step.step
            }}</NDescriptionsItem>
            <NDescriptionsItem label="模型">
              {{
                node.step.request?.provider
                  ? `${node.step.request.provider} / `
                  : ""
              }}{{ node.step.request?.model ?? "未知" }}
            </NDescriptionsItem>
            <NDescriptionsItem label="结束原因">{{
              node.step.finishReason ?? "—"
            }}</NDescriptionsItem>
            <NDescriptionsItem label="输入 Tokens">{{
              node.step.usage?.inputTokens ?? 0
            }}</NDescriptionsItem>
            <NDescriptionsItem label="输出 Tokens">{{
              node.step.usage?.outputTokens ?? 0
            }}</NDescriptionsItem>
            <NDescriptionsItem label="工具数">{{
              node.step.tools.length
            }}</NDescriptionsItem>
          </NDescriptions>

          <NCollapse v-if="node.step.request">
            <NCollapseItem
              :title="`模型请求 · ${node.step.request.messages.length} 条消息`"
              name="request"
            >
              <MessageTree :messages="node.step.request.messages" />
            </NCollapseItem>
          </NCollapse>

          <NCard v-if="node.step.reasoning.length" title="推理" size="small">
            <NCode :code="node.step.reasoning.join('')" word-wrap />
          </NCard>
          <NCard v-if="node.step.text.length" title="模型文本" size="small">
            <NCode :code="node.step.text.join('')" word-wrap />
          </NCard>

          <NCollapse v-if="node.step.tools.length">
            <NCollapseItem
              v-for="tool in node.step.tools"
              :key="tool.callId"
              :name="tool.callId"
            >
              <template #header>
                <NSpace align="center">
                  <NText>{{ tool.toolName }}</NText>
                  <NTag
                    v-if="tool.result"
                    size="small"
                    :type="tool.result.ok ? 'success' : 'error'"
                  >
                    {{ tool.result.ok ? "成功" : "失败" }} ·
                    {{ tool.result.durationMs }}ms
                  </NTag>
                </NSpace>
              </template>
              <NSpace vertical>
                <NCard size="small" title="Input" embedded>
                  <JsonCode :value="tool.input" />
                </NCard>
                <NCard size="small" title="Result" embedded>
                  <JsonCode :value="tool.result?.output ?? '（等待结果）'" />
                </NCard>
              </NSpace>
            </NCollapseItem>
          </NCollapse>
        </template>

        <template v-else-if="node.kind === 'tone'">
          <NEmpty v-if="!tone" description="没有语气润色事件" />
          <template v-else>
            <NDescriptions bordered :column="3" size="small">
              <NDescriptionsItem label="模型">{{
                tone.model ?? "未知"
              }}</NDescriptionsItem>
              <NDescriptionsItem label="温度">{{
                tone.temperature ?? "—"
              }}</NDescriptionsItem>
              <NDescriptionsItem label="状态">
                <NTag
                  :type="tone.live ? 'info' : tone.ok ? 'success' : 'error'"
                >
                  {{ tone.live ? "生成中" : tone.ok ? "成功" : "失败" }}
                </NTag>
              </NDescriptionsItem>
              <NDescriptionsItem label="分段">{{
                tone.segments.length
              }}</NDescriptionsItem>
              <NDescriptionsItem label="已发送">{{
                tone.sent
              }}</NDescriptionsItem>
              <NDescriptionsItem label="耗时"
                >{{ tone.durationMs ?? "—" }}ms</NDescriptionsItem
              >
            </NDescriptions>
            <NButton text type="primary" @click="showDraft = !showDraft">
              {{ showDraft ? "隐藏原始草稿" : "查看原始草稿" }}
            </NButton>
            <NCard v-if="showDraft" title="原始草稿" size="small">
              <NCode :code="tone.draft || '（空）'" word-wrap />
            </NCard>
            <NCard title="润色结果" size="small">
              <NCode :code="tone.text || '（空）'" word-wrap />
            </NCard>
            <NAlert v-if="tone.degraded" type="warning" title="已降级">
              润色失败，最终发送使用了原始草稿。
            </NAlert>
          </template>
        </template>

        <template v-else-if="node.kind === 'reply'">
          <NCard v-if="forward" title="合并转发" size="small">
            <NDescriptions :column="3" bordered size="small">
              <NDescriptionsItem label="标题">{{
                forward.title
              }}</NDescriptionsItem>
              <NDescriptionsItem label="分段">{{
                forward.segments
              }}</NDescriptionsItem>
              <NDescriptionsItem label="字符">{{
                forward.totalChars
              }}</NDescriptionsItem>
              <NDescriptionsItem label="状态">
                <NTag :type="forward.ok ? 'success' : 'error'">
                  {{ forward.ok ? "成功" : "失败，已回退" }}
                </NTag>
              </NDescriptionsItem>
            </NDescriptions>
          </NCard>
          <NList v-if="replies.length" bordered>
            <template #header>实际发送的消息</template>
            <NListItem v-for="reply in replies" :key="reply.index">
              <template #prefix>
                <NTag :type="reply.ok ? 'success' : 'error'"
                  >#{{ reply.index + 1 }}</NTag
                >
              </template>
              <NText class="pre-wrap">{{ reply.text }}</NText>
              <template #suffix>
                <NText depth="3">{{ reply.durationMs ?? "—" }}ms</NText>
              </template>
            </NListItem>
          </NList>
          <NCard v-else-if="run.reply" title="最终回复" size="small">
            <NText class="pre-wrap">{{ run.reply }}</NText>
          </NCard>
          <NEmpty v-else description="没有最终回复" />
        </template>

        <template v-else-if="node.kind === 'events'">
          <NDataTable
            :columns="eventColumns"
            :data="run.events"
            :row-key="(row: ObsEvent) => row.seq"
            :pagination="false"
            :scroll-x="792"
            :max-height="640"
            striped
          />
        </template>
      </NSpace>
    </NScrollbar>
  </NFlex>
</template>
