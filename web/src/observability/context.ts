import {
  inject,
  onBeforeUnmount,
  onMounted,
  provide,
  shallowRef,
  type InjectionKey,
  type Ref,
} from "vue";
import { ObservabilityStore, type DashboardState } from "./store.js";

export interface DashboardContext {
  store: ObservabilityStore;
  state: Ref<DashboardState>;
}

const dashboardKey: InjectionKey<DashboardContext> = Symbol("dashboard");

export function provideDashboard(
  store = new ObservabilityStore(),
): DashboardContext {
  const state = shallowRef<DashboardState>({
    runs: [],
    connection: "idle",
    error: null,
  });
  const unsubscribe = store.subscribe((next) => {
    state.value = next;
  });
  const context = { store, state };
  provide(dashboardKey, context);
  onMounted(() => void store.connect());
  onBeforeUnmount(() => {
    unsubscribe();
    store.close();
  });
  return context;
}

export function useDashboard(): DashboardContext {
  const context = inject(dashboardKey);
  if (!context) throw new Error("dashboard context is not provided");
  return context;
}
