<script setup lang="ts">
import { computed } from "vue";
import { NCode } from "naive-ui";

const props = defineProps<{ value: unknown }>();
const code = computed(() => {
  try {
    return JSON.stringify(props.value, null, 2);
  } catch {
    return String(props.value);
  }
});
</script>

<template>
  <NCode :code="code" language="json" word-wrap />
</template>
