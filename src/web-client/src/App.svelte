<script lang="ts">
  import MainScreen from './lib/components/MainScreen.svelte';
</script>

<!-- No login gate: the daemon only answers its own Electron app (IPC). -->
<MainScreen />
