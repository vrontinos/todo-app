export const RETURN_SHEET_ROLES = ['returns', 'service']

export function getSheetCompletionRoute(task, lists) {
  const current = lists.find((list) => String(list.id) === String(task.list_id))
  if (!current || current.view_mode !== 'sheet') return null

  if (RETURN_SHEET_ROLES.includes(current.sheet_role) && !task.completed) {
    const destination = lists.find((list) => list.owner_user_id === current.owner_user_id
      && list.sheet_role === 'completed' && list.view_mode === 'sheet')
    return destination ? {
      targetListId: destination.id,
      originListId: current.id,
      completed: true,
    } : null
  }

  if (current.sheet_role === 'completed' && task.completed) {
    const origin = lists.find((list) => String(list.id) === String(task.sheet_origin_list_id)
      && list.owner_user_id === current.owner_user_id
      && RETURN_SHEET_ROLES.includes(list.sheet_role) && list.view_mode === 'sheet')
    return origin ? {
      targetListId: origin.id,
      originListId: null,
      completed: false,
    } : null
  }

  return null
}

export function groupCompletedSheetTasks(tasks, lists, ownerId) {
  const source = (role) => lists.find((list) => list.owner_user_id === ownerId && list.sheet_role === role)
  const returns = source('returns')
  const service = source('service')
  const groups = [
    { key: 'returns', title: 'Επιστροφές', sourceId: returns?.id },
    { key: 'service', title: 'Service / Εγγυήσεις', sourceId: service?.id },
  ].map((group) => ({
    ...group,
    tasks: tasks.filter((task) => group.sourceId != null
      && String(task.sheet_origin_list_id) === String(group.sourceId)),
  }))

  const groupedIds = new Set(groups.flatMap((group) => group.tasks.map((task) => task.id)))
  const other = tasks.filter((task) => !groupedIds.has(task.id))
  if (other.length) groups.push({ key: 'other', title: 'Άλλες εργασίες', tasks: other })
  return groups
}
