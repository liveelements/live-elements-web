import liveElements from 'live-testspec/lib/vite-plugin-live-elements.mjs'

export default {
    plugins: [liveElements()],
    test: {
        environment: 'node',
        include: ['test/core/*.lv', 'packages/live-elements-web-cli/test/*Test.lv']
    }
}
