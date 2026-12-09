<script setup lang="ts">
import { _nextTick, groupBy, isMobile, loadJsLib, resourceWrap, useNav } from '@/core/utils'
import { withAppBaseURL } from '@/core/utils/base-url'
import { BackIcon, BaseButton, BaseIcon, BaseInput, BasePage, Toast } from '@/base'
import type { DictResource } from '@/core/types/types.ts'
import { useRuntimeStore } from '@/core/stores/runtime.ts'
import Empty from '@/components/Empty.vue'
import DictList from '@/components/list/DictList.vue'
import DictGroup from '@/components/list/DictGroup.vue'
import { useBaseStore } from '@/core/stores/base.ts'
import { useRouter } from 'vue-router'
import { computed, watch } from 'vue'
import { getDefaultDict } from '@/core/types/func.ts'
import { useFetch } from '@vueuse/core'
import { DICT_LIST, LIB_JS_URL, TourConfig } from '@/core/config/env.ts'
import { useSettingStore } from '@/core/stores/setting.ts'

const { nav } = useNav()
const runtimeStore = useRuntimeStore()
const settingStore = useSettingStore()
const store = useBaseStore()
const router = useRouter()

function selectDict(e) {
  console.log(e.dict)
  getDictDetail(e.dict)
}

async function getDictDetail(val: DictResource) {
  runtimeStore.editDict = getDefaultDict(val)
  nav('/dict', { from: 'list' })
}

function groupByDictTags(dictList: DictResource[]) {
  return dictList.reduce<Record<string, DictResource[]>>((result, dict) => {
    dict.tags.forEach(tag => {
      if (result[tag]) {
        result[tag].push(dict)
      } else {
        result[tag] = [dict]
      }
    })
    return result
  }, {})
}

const { data: dict_list, isFetching } = useFetch(resourceWrap(DICT_LIST.WORD.ALL)).json()

const groupedByCategoryAndTag = $computed(() => {
  let data = []
  if (!dict_list.value) return data
  const groupByCategory = groupBy(dict_list.value, 'category')
  for (const [key, value] of Object.entries(groupByCategory)) {
    data.push([key, groupByDictTags(value)])
  }
  // 导入的词库存在用户书单（store.word.bookList）里，不在静态目录中，需并进来展示
  const imported = store.word.bookList.filter(b => b.custom)
  if (imported.length) {
    data.push(['导入', groupByDictTags(imported)])
  }
  return data
})

let showSearchInput = $ref(false)
let searchKey = $ref('')

// ---- 从磁盘导入词库 ----
// 选择词库 JSON（单词数组，与官方词库文件同格式）→ 校验 → 挂进书单。
// 走自定义词库同一条持久化通道（store.word.bookList），重启不丢、可编辑、可收藏单词。
let importing = $ref(false)

function triggerImport() {
  ;(document.getElementById('moss-dict-import') as HTMLInputElement | null)?.click()
}

// 完整词库目录（240 条元数据）：按文件名找回原词库的名称/分类/标签
let catalogIndex: Map<string, any> | null = null
async function loadCatalogIndex() {
  if (catalogIndex) return catalogIndex
  try {
    const res = await fetch(withAppBaseURL('list/word-catalog.json'))
    const list: any[] = res.ok ? await res.json() : []
    catalogIndex = new Map(
      list.filter(e => e.url).map(e => [String(e.url).toLowerCase().split('/').pop() as string, e]),
    )
  } catch {
    catalogIndex = new Map()
  }
  return catalogIndex
}

async function onImportFiles(e: Event) {
  const input = e.target as HTMLInputElement
  const files = Array.from(input.files ?? [])
  input.value = ''
  if (!files.length || importing) return
  importing = true
  const index = await loadCatalogIndex()
  let ok = 0
  for (const f of files) {
    try {
      const raw = JSON.parse(await f.text())
      if (!Array.isArray(raw) || !raw.length || typeof raw[0]?.word !== 'string') {
        throw new Error('不是词库文件（应为单词 JSON 数组）')
      }
      const fallbackName = f.name.replace(/\.json$/i, '')
      // 文件名能对上完整目录的，用原词库的元数据（名称/分类/标签/简介）
      const meta = index?.get(f.name.toLowerCase())
      const name = meta?.name || fallbackName
      if (store.word.bookList.some(b => b.name === name)) {
        Toast.warning(`书单里已有「${name}」，跳过`)
        continue
      }
      store.word.bookList.push(
        getDefaultDict({
          id: 'imported-' + Date.now() + '-' + ok,
          enName: meta?.enName || fallbackName,
          name,
          description: meta?.description || `从磁盘导入的词库，共 ${raw.length} 词`,
          length: raw.length,
          category: meta?.category || '导入',
          tags: meta?.tags?.length ? meta.tags : ['导入'],
          language: meta?.language || 'en',
          translateLanguage: meta?.translateLanguage || 'zh_CN',
          custom: true,
          words: raw,
        }),
      )
      ok++
    } catch (err: any) {
      Toast.error(`「${f.name}」导入失败：${err?.message ?? err}`)
    }
  }
  importing = false
  if (ok) Toast.success(`已导入 ${ok} 本词库`)
}

// 分组里只要有一本是导入的，就开启删除按钮（Book 卡片自身只对 custom 显示）
function groupHasCustom(groupByTag: Record<string, any[]>) {
  return Object.values(groupByTag ?? {}).some(tags => tags.some(d => d?.custom))
}

function onDelDict({ dict }) {
  const list = store.word.bookList
  const idx = list.findIndex(b => b.id === dict.id)
  if (idx < 0) return
  list.splice(idx, 1)
  if (store.word.studyIndex === idx) {
    store.word.studyIndex = -1
  } else if (store.word.studyIndex > idx) {
    store.word.studyIndex--
  }
  Toast.success(`已删除「${dict.name}」`)
}

const searchList = computed<any[]>(() => {
  if (searchKey) {
    let s = searchKey.toLowerCase()
    return dict_list.value.filter(item => {
      return (
        item.enName.toLowerCase().includes(s) ||
        item.name.toLowerCase().includes(s) ||
        item.category.toLowerCase().includes(s) ||
        item.tags.join('').replace('所有', '').toLowerCase().includes(s) ||
        item?.url?.toLowerCase?.().includes?.(s)
      )
    })
  }
  return []
})

watch(dict_list, val => {
  if (!val.length) return
  let cet4 = val.find(v => v.id === 1)
  if (!cet4) return
  _nextTick(async () => {
    const Shepherd = await loadJsLib('Shepherd', LIB_JS_URL.SHEPHERD)
    const tour = new Shepherd.Tour(TourConfig)
    tour.on('cancel', () => {
      localStorage.setItem('tour-guide', '1')
    })
    tour.addStep({
      id: 'step2',
      text: '选一本自己准备学习的词典',
      attachTo: { element: '#dict-1', on: 'bottom' },
      buttons: [
        {
          text: `下一步（2/${TourConfig.total}）`,
          action() {
            tour.next()
            selectDict({ dict: cet4 })
          },
        },
      ],
    })

    const r = localStorage.getItem('tour-guide')
    if (settingStore.first && !r && !isMobile()) {
      tour.start()
    }
  }, 500)
})
</script>

<template>
  <BasePage>
    <div class="card min-h-200 dict-list-page" v-loading="isFetching">
      <div class="flex items-center relative gap-2 header-section">
        <BackIcon class="z-2" @click="router.back" />
        <div class="flex flex-1 gap-4" v-if="showSearchInput">
          <BaseInput clearable placeholder="请输入词典名称/缩写/类别" v-model="searchKey" class="flex-1" autofocus />
          <BaseButton @click="((showSearchInput = false), (searchKey = ''))">{{ $t('cancel') }}</BaseButton>
        </div>
        <div class="py-1 flex flex-1 justify-end" v-else>
          <span class="page-title absolute w-full center">{{ $t('dict_list') }}</span>
          <BaseButton class="z-1 mr-2" @click="triggerImport">导入词库</BaseButton>
          <input
            id="moss-dict-import"
            type="file"
            accept=".json,application/json"
            multiple
            style="display: none"
            @change="onImportFiles"
          />
          <BaseIcon :title="$t('search')" @click="showSearchInput = true" class="z-1" icon="fluent:search-24-regular">
            <IconFluentSearch24Regular />
          </BaseIcon>
        </div>
      </div>
      <div class="mt-4" v-if="searchKey">
        <DictList
          v-if="searchList.length"
          @selectDict="selectDict"
          :list="searchList"
          quantifier="词"
          :select-id="'-1'"
        />
        <Empty v-else text="没有相关词典" />
      </div>
      <div class="w-full" v-else>
        <DictGroup
          v-for="item in groupedByCategoryAndTag"
          :select-id="store.sdict.id"
          :allow-delete="groupHasCustom(item[1])"
          @selectDict="selectDict"
          @del="onDelDict"
          quantifier="词"
          :groupByTag="item[1]"
          :category="item[0]"
        />
      </div>
    </div>
  </BasePage>
</template>

<style scoped lang="scss">

@media (max-width: 768px) {
  .dict-list-page {
    padding: 0.8rem;
    margin-bottom: 1rem;

    .header-section {
      flex-direction: column;
      gap: 0.5rem;

      .flex.flex-1.gap-4 {
        width: 100%;

        .base-input {
          font-size: 0.9rem;
        }

        .base-button {
          padding: 0.5rem 0.8rem;
          font-size: 0.9rem;
        }
      }

      .py-1.flex.flex-1.justify-end {
        width: 100%;

        .page-title {
          font-size: 1.2rem;
        }

        .base-icon {
          font-size: 1.2rem;
        }
      }
    }

    .mt-4 {
      margin-top: 0.8rem;
    }
  }
}

// 超小屏幕适配
@media (max-width: 480px) {
  .dict-list-page {
    padding: 0.5rem;

    .header-section {
      .flex.flex-1.gap-4 {
        .base-input {
          font-size: 0.8rem;
        }

        .base-button {
          padding: 0.4rem 0.6rem;
          font-size: 0.8rem;
        }
      }

      .py-1.flex.flex-1.justify-end {
        .page-title {
          font-size: 1rem;
        }

        .base-icon {
          font-size: 1rem;
        }
      }
    }
  }
}
</style>
