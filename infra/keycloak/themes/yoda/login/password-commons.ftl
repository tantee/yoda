<#-- "Sign out of other devices" (base password-commons.ftl) as a Yoda checkbox row. -->
<#macro logoutOtherSessions>
    <div id="kc-form-options" class="yoda-check">
        <input type="checkbox" id="logout-sessions" name="logout-sessions" value="on" class="yoda-choice__input">
        <label for="logout-sessions">${msg("logoutOtherSessions")}</label>
    </div>
</#macro>
