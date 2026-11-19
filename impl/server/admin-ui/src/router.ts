import { createRouter, createWebHistory } from 'vue-router'
import Layout from './views/Layout.vue'
import Users from './views/Users.vue'
import Articles from './views/Articles.vue'
import Usage from './views/Usage.vue'

const router = createRouter({
  history: createWebHistory(import.meta.env.BASE_URL), // '/admin/'
  routes: [
    {
      path: '/',
      component: Layout,
      redirect: '/users',
      children: [
        { path: 'users', name: 'users', component: Users, meta: { title: '用户管理' } },
        { path: 'articles', name: 'articles', component: Articles, meta: { title: '文章审核' } },
        { path: 'usage', name: 'usage', component: Usage, meta: { title: '用量统计' } },
      ],
    },
    { path: '/:pathMatch(.*)*', redirect: '/users' },
  ],
})

export default router
