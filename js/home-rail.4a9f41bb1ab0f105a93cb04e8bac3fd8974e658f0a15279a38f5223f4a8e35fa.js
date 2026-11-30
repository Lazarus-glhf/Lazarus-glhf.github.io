const rail = document.querySelector('.home-rail');
const sidebar = rail.parentElement;
const dialog = document.querySelector('#home-rail-dialog');
const opener = document.querySelector('.rail-open');

opener.hidden = false;
opener.addEventListener('click', () => {
    dialog.append(rail);
    dialog.showModal();
});

dialog.addEventListener('close', () => sidebar.append(rail));
window.matchMedia('(min-width: 1024px)').addEventListener('change', ({ matches }) => {
    if (matches && dialog.open) dialog.close();
});
